// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { robotInput } from '../src/core/hmi/robot-path-command-resolution';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';
import { robotPlacementFixture } from './helpers/robot-placement-fixture';

it('requires the complete canonical path even for a unique suffix and lists both identities on ambiguity', () => {
  const registry = new NodeRegistry(), scene = new Scene();
  setNodeId(scene, 'root');
  function add(id: string) {
    const parent = new Object3D(), node = new Object3D();
    parent.name = id; node.name = 'P3'; setNodeId(parent, id); setNodeId(node, id + '-point');
    scene.add(parent); parent.add(node);
    registry.registerNode(id + '/P3', node);
    registry.register('IKTarget', id + '/P3', { node });
    registry.registerDocument(scene);
    return node;
  }
  const first = add('A');
  const a = { path: 'A/P3', address: '#A-point' };
  const find = (input: string) => robotInput(registry, input, 'IKTarget');
  expect(find('P3')).toMatchObject({ code: 'target-not-found', candidates: [a] });
  const second = add('B');
  const b = { path: 'B/P3', address: '#B-point' };
  expect(find('P3')).toMatchObject({ code: 'target-ambiguous', candidates: [a, b],
    error: expect.stringMatching(/A\/P3 #A-point.*B\/P3 #B-point/) });
  for (const bad of ['Missing', '#dead', '#A', 'Wrong/P3']) expect(find(bad)).toMatchObject({ code: 'target-not-found' });
  for (const key of [a.path, a.address]) expect(find(key)).toMatchObject({ ...a, node: first });
  for (const key of [b.path, b.address]) expect(find(key)).toMatchObject({ ...b, node: second });
});

it('requires the occurrence for shared file ids and accepts the full displayed path', async () => {
  const f = await robotPlacementFixture(true, true);
  try {
    expect(robotInput(f.registry, '#target', 'IKTarget')).toMatchObject({ code: 'target-not-found' });
    for (const occurrence of f.occurrences) {
      const node = f.registry.getNodeByAddress('target', occurrence)!;
      const path = f.registry.getPathForNode(node)!, address = occurrence + '#target';
      for (const key of [path, address]) {
        const hit = robotInput(f.registry, key, 'IKTarget');
        expect('node' in hit && hit.node).toBe(node);
        expect(hit).toMatchObject({ path, address });
      }
    }
  } finally { f.dispose(); }
});

it('records refused inputs as failed steps and resolved targets by address', async () => {
  const r = await robotQuickDocumentRig(), recorder = new MacroRecorder(), book = macroBookOf(r.doc);
  try {
    recorder.start(r.doc, book, 'Points', { id: 'robot-doc', name: 'Robot program' });
    const set = (targetPath: string) => runCommandStep({ command: 'ik.target.set',
      args: { targetPath, fieldsJson: '{"WaitForSeconds":0.5}' }, viewer: r.viewer,
      registry: r.commands, recorder, doc: r.doc });
    expect(await set('Missing')).toMatchObject({ recorded: true, result: { ok: false } });
    expect(await set('Target0')).toMatchObject({ recorded: true, result: { ok: true } });
    recorder.stop();
    const steps = book.macros.get('Points')!.steps;
    expect(steps).toMatchObject([
      { kind: 'command', command: 'ik.target.set', args: { targetPath: 'Missing' }, result: { status: 'failed' } },
      { kind: 'command', command: 'ik.target.set', args: { targetPath: '#rig-9' } },
    ]);
    const refused = steps[0];
    if (refused.kind !== 'command') throw new Error('Expected a command step');
    expect(await r.commands.execute(refused.command, refused.args, { viewer: r.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, reason: expect.stringContaining('target-not-found') });
  } finally { if (recorder.isRecordingFor(r.doc)) recorder.stop(); r.dispose(); }
});
