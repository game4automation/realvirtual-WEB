// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { robotQuickDocumentRig } from './helpers/robot-quick-document-rig';
import { robotPathCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { runCommandStep, McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { getViewLockPolicy, setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import * as documentGate from '../src/core/hmi/robot-point-document-gate';
import { WORKOBJECT_HOME_PLACED_REFUSAL } from '../src/core/hmi/rv-workobject-home-rule';
import { createSignalWriter } from '../src/core/engine/rv-signal-store';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';

const cleanups: Array<() => void> = [];
afterEach(() => { cleanups.splice(0).reverse().forEach(fn => fn()); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const id = 'ikPath.setWorkObjectHome';
async function rig() {
  const r = await robotQuickDocumentRig(true); cleanups.push(r.dispose);
  const descriptor = robotPathCommandDescriptors().find(d => d.id === id)!;
  r.commands.register(descriptor); await r.commands.preload([id]);
  const args = { path: r.registry.getAddressForNode(r.a.path.node)!,
    pos: [123.125, -4.5, 67] as [number, number, number], rot: [30, -40, 50] as [number, number, number] };
  return { ...r, descriptor, args, execute: (values: unknown = args) => r.commands.execute(id, values, { viewer: r.viewer, origin: 'mcp' }) };
}

it('sets both serialized Unity fields in exactly one undo/redo step', async () => {
  const r = await rig(), raw = () => r.a.path.node.userData.realvirtual.IKPath;
  const before = { pos: raw().WorkObjectHomePos, rot: raw().WorkObjectHomeRot };
  const input = { ...r.args, path: r.registry.getPathForNode(r.a.path.node)! };
  expect(await r.execute(input)).toMatchObject({ ok: true, value: r.args });
  expect(raw().WorkObjectHomePos).toEqual({ x: 123.125, y: -4.5, z: 67 });
  expect(raw().WorkObjectHomeRot).toEqual({ x: 30, y: -40, z: 50 });
  expect(r.a.path.WorkObjectHomePos.x).toBe(-123.125);
  expect(r.doc.opCount).toBe(1);
  await r.doc.undo();
  expect(raw().WorkObjectHomePos).toEqual(before.pos); expect(raw().WorkObjectHomeRot).toEqual(before.rot);
  expect(r.doc.opCount).toBe(0);
  await r.doc.redo();
  expect(raw().WorkObjectHomePos).toEqual({ x: 123.125, y: -4.5, z: 67 });
  expect(raw().WorkObjectHomeRot).toEqual({ x: 30, y: -40, z: 50 });
  expect(r.doc.opCount).toBe(1);
});

it('records exactly the explicit values and replays them after the source inputs change', async () => {
  const r = await rig(), recorder = new MacroRecorder(), book = macroBookOf(r.doc);
  recorder.start(r.doc, book, 'Home', { id: 'robot-doc', name: 'Robot program' });
  const outcome = await runCommandStep({ command: id, args: r.args, viewer: r.viewer, registry: r.commands, recorder, doc: r.doc });
  expect(outcome.result.ok).toBe(true); expect(outcome.recorded).toBe(true); recorder.stop();
  expect(book.macros.get('Home')!.steps).toEqual([expect.objectContaining({ kind: 'command', command: id, args: r.args })]);
  await r.doc.undo();
  r.a.path.WorkObjectX = 'Changed/Source/X'; r.a.path.WorkObjectValid = 'Changed/Source/Valid';
  r.signalStore.register('Changed.X', 'Changed/Source/X', 0, 'PLCOutputFloat');
  r.signalStore.register('Changed.Valid', 'Changed/Source/Valid', true, 'PLCOutputBool');
  const source = createSignalWriter(r.signalStore, 'test:changed-source', 'interface');
  source.setByPath('Changed/Source/X', 9000); source.setByPath('Changed/Source/Valid', false);
  expect((await r.execute(outcome.args)).ok).toBe(true);
  expect(r.a.path.node.userData.realvirtual.IKPath.WorkObjectHomePos).toEqual({ x: 123.125, y: -4.5, z: 67 });
  expect(r.a.path.node.userData.realvirtual.IKPath.WorkObjectHomeRot).toEqual({ x: 30, y: -40, z: 50 });
});

it('is classified edit and web_query refuses before the lazy body loads', async () => {
  const r = await rig(), loader = vi.fn(r.descriptor.impl);
  cleanups.push(commandRegistry.register({ ...r.descriptor, impl: loader }));
  expect(commandClassOf(r.descriptor)).toBe('edit');
  const reply: unknown = JSON.parse(await new McpCommandTools(() => r.viewer).webQuery(id, JSON.stringify(r.args)));
  expect(reply).toMatchObject({ ok: false, kind: 'not-read-only', use: 'web_execute' });
  expect(loader).not.toHaveBeenCalled(); expect(r.doc.opCount).toBe(0);
});

it.each(['ui', 'mcp'] as const)('shares the read-only Inspector gate for %s', async origin => {
  const r = await rig(), policy = getViewLockPolicy(); cleanups.push(() => setViewLockPolicy(policy));
  setViewLockPolicy({ readOnlyInspector: true });
  expect(await r.commands.execute(id, r.args, { viewer: r.viewer, origin })).toMatchObject({ ok: false, reason: 'restricted-view' });
  expect(r.doc.opCount).toBe(0);
});

it('obeys the document save gate and the named placed-content refusal', async () => {
  const r = await rig();
  const gate = vi.spyOn(documentGate, 'robotPointDocumentRefusal').mockReturnValue('The document is read-only');
  expect(await r.execute()).toMatchObject({ ok: false, reason: 'The document is read-only' });
  gate.mockReturnValue(undefined);
  vi.spyOn(r.registry, 'docOccurrenceOf').mockReturnValue('outer/inner');
  expect(await r.execute()).toMatchObject({ ok: false, reason: WORKOBJECT_HOME_PLACED_REFUSAL });
  expect(r.doc.opCount).toBe(0);
});

it('uses the same active field-target admission as the number fields before either write', async () => {
  const r = await rig(), target = getActiveEditTarget(); cleanups.push(() => setActiveEditTarget(target));
  setActiveEditTarget({ ...target, available: true, trySetField: () => ({ ok: false, reason: 'Home fields are read-only' }) });
  expect(await r.execute()).toMatchObject({ ok: false, reason: 'Home fields are read-only' });
  expect(r.doc.opCount).toBe(0);
});

it.each([
  { pos: [1, 2] }, { pos: [1, 2, 3, 4] }, { rot: [1, 2] }, { rot: [1, 2, 3, 4] },
  { pos: [1, NaN, 3] }, { rot: [1, NaN, 3] }, { pos: [1, Infinity, 3] }, { rot: [361, 0, 0] },
  { path: 'Robot/Path' }, { unexpected: true },
])('refuses malformed explicit arguments without an op: %j', async patch => {
  const r = await rig(); expect(await r.execute({ ...r.args, ...patch })).toMatchObject({ ok: false }); expect(r.doc.opCount).toBe(0);
});
