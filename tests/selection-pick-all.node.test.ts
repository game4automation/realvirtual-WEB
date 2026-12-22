// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, PerspectiveCamera, Scene, Vector3 } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RaycastManager } from '../src/core/engine/rv-raycast-manager';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSelectionCommandsRegistered } from '../src/core/hmi/selection-commands';
import { RvDocument } from '../src/core/ops/rv-document';
import { McpCommandTools, runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { macroBookOf, MacroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

vi.mock('../src/core/hmi/rv-command-registry', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});

const id = 'selection.pickAll';
const gate = 'selection.selectOther';
const type = 'TestPickAllCommand';
registerComponentSchema(type, {}, { pick: 'select' });
const point = { x: 100, y: 50 };
const ray = { origin: [1, 2, 3], direction: [0, 3, -4] };

function fixture() {
  const scene = new Scene(), registry = new NodeRegistry();
  const camera = new PerspectiveCamera(40, 2, 0.01, 100);
  camera.position.z = 10;
  camera.updateMatrixWorld(true);
  const renderer = { domElement: Object.assign(new EventTarget(), {
    style: { cursor: '' },
    getBoundingClientRect: () => ({ left: 45, top: 27, width: 200, height: 100 }),
  }) as unknown as HTMLCanvasElement };
  const manager = new RaycastManager(renderer, () => camera, scene, registry,
    { highlight() {}, clear() {} } as unknown as import('../src/core/engine/rv-highlight-manager').RVHighlightManager,
    { emit() {} });
  manager.enableHoverType(type, true);
  const nodes = ['Cover', 'Rod'].map(name => {
    const node = new Object3D();
    node.name = name;
    node.userData.realvirtual = { [type]: { enabled: true } };
    scene.add(node);
    registry.registerNode(name, node);
    registry.register(type, name, {});
    return node;
  });
  const rays: { origin: Vector3; direction: Vector3 }[] = [];
  manager.setBackend({
    raycast(rc, out) {
      rays.push(rc.ray.clone());
      for (const [i, object] of nodes.entries()) {
        out.push({ object, distance: i + 1, point: rc.ray.at(i + 1, new Vector3()) });
      }
    },
    resolveHit: hit => hit.object,
    resolvePath: () => null,
  });
  const select = vi.fn();
  const viewer = {
    renderer, registry, raycastManager: manager, modes: { activeMode: 'hmi' },
    selectionManager: { select, getSnapshot: () => ({ selectedPaths: ['Existing'] }) },
  } as unknown as RVViewer;
  const tools = new McpCommandTools(() => viewer);
  const query = async (args: unknown) => JSON.parse(await tools.webQuery(id, JSON.stringify(args)));
  return { viewer, manager, tools, query, rays, select };
}

let f: ReturnType<typeof fixture>;
beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', [gate]);
  ensureSelectionCommandsRegistered();
  f = fixture();
});
afterEach(() => {
  f.manager.dispose();
  commandRegistry.attachViewer(undefined);
  vi.unstubAllGlobals();
});

describe('selection.pickAll (plan-2797 P3)', () => {
  it('advertises a gated read query and refuses dispatch when the gate is closed', async () => {
    const desc = commandRegistry.get(id)!;
    expect(desc.undoLabel).toBeUndefined();
    expect(desc.eagerImpl).toBeUndefined();
    expect(commandClassOf(desc)).toBe('read');
    const listing = async () => JSON.parse(await f.tools.webCommands(id)).commands;
    expect(await listing()).toEqual([expect.objectContaining({
      id, available: true, door: 'web_query', readOnly: true, macro: false, scope: 'none',
      argsSchema: { x: 'number', y: 'number', origin: 'number[]', direction: 'number[]', limit: 'number' },
    })]);
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const reason = 'unavailable: Select other is an internal development feature';
    expect(await listing()).toMatchObject([{ id, available: true }]);
    expect(await f.query(point)).toMatchObject({ ok: false, kind: 'disabled', error: reason });
    expect(commandRegistry.enabled(id, point, f.viewer)).toEqual({ reason });
    const { selectionPickAll } = await import('../src/core/hmi/selection-command-impl');
    const ctx = { viewer: f.viewer, doc: null, handle: null, mode: 'hmi', selection: [] };
    expect(() => selectionPickAll.run(ctx, point)).toThrow(expect.objectContaining({ kind: 'unavailable', message: reason }));
    expect(f.rays).toHaveLength(0);
  });

  it.each([
    {}, { ...point, ...ray }, { ...point, direction: ray.direction }, { ...ray, x: 1 },
    { x: 1 }, { y: 1 }, { origin: ray.origin }, { direction: ray.direction },
    { ...point, x: NaN }, { ...point, y: Infinity }, { ...point, x: '1' },
    { ...ray, origin: [0, 0] }, { ...ray, direction: [0, 1, 2, 3] },
    { ...ray, origin: [0, NaN, 0] }, { ...ray, direction: [0, 0, Infinity] },
    { ...ray, direction: [0, 0, 0] }, { ...point, limit: 21 }, { ...ray, limit: -1 },
    { ...point, limit: 1.5 }, { ...point, limit: NaN }, { ...point, limit: null },
  ])('rejects invalid arguments before casting (%j)', async args => {
    // Dispatch directly so NaN and Infinity reach validation unchanged.
    expect(await commandRegistry.execute(id, args, { viewer: f.viewer, origin: 'mcp' })).toMatchObject({ ok: false });
    expect(f.rays).toHaveLength(0);
  });

  it('maps canvas CSS pixels, returns only JSON fields and restores the shared pointer and ray', async () => {
    const caster = f.manager['raycaster'], pointer = f.manager['pointer'];
    caster.set(new Vector3(8, 7, 6), new Vector3(0, 1, 0));
    pointer.set(0.7, -0.5);
    const before = caster.ray.clone(), ndc = pointer.clone();
    const result = await f.query({ ...point, limit: 1 });
    expect(result).toMatchObject({ ok: true, recorded: false });
    expect(result.value).toEqual({ candidates: [{ path: 'Cover', name: 'Cover', types: [type], distance: 1, rank: 1 }] });
    expect(f.rays[0].origin.toArray()).toEqual([0, 0, 10]);
    expect(f.rays[0].direction.distanceTo(new Vector3(0, 0, -1))).toBeLessThan(1e-8);
    expect(caster.ray).toEqual(before);
    expect(pointer).toEqual(ndc);
    expect(f.select).not.toHaveBeenCalled();
  });

  it('blocks only screen picks and normalizes explicit world rays', async () => {
    f.manager.pickBlocked = () => true;
    expect(await f.query(point)).toMatchObject({ ok: true, value: { candidates: [] } });
    expect(f.rays).toHaveLength(0);
    const result = await f.query({ ...ray, limit: 20 });
    expect(result.value.candidates).toHaveLength(2);
    expect(result.value.candidates[1]).toEqual({ path: 'Rod', name: 'Rod', types: [type], distance: 2, rank: 2 });
    expect(f.rays[0].origin.toArray()).toEqual(ray.origin);
    expect(f.rays[0].direction.distanceTo(new Vector3(0, 0.6, -0.8))).toBeLessThan(1e-8);
  });

  it('leaves history and an active macro recording unchanged', async () => {
    const doc = new RvDocument({ id: 'pick', name: 'Pick', mode: 'asset',
      executor: { async applyForward() {}, async applyInverse() {} } });
    const recorder = new MacroRecorder();
    try {
      const book = macroBookOf(doc);
      recorder.start(doc, book, 'pick', { name: 'Pick' });
      const history = doc.captureHistory(), seq = doc.changeSeq;
      const result = await runCommandStep({ command: id, args: ray, viewer: f.viewer, doc, recorder, registry: commandRegistry });
      expect(result).toMatchObject({ result: { ok: true }, recorded: false });
      expect(book.macros.get('pick')?.steps).toEqual([]);
      expect(doc.changeSeq).toBe(seq);
      expect(doc.captureHistory()).toEqual(history);
    } finally {
      recorder._resetForTest();
      doc.dispose();
    }
  });
});
