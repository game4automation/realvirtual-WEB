// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import '../src/behaviors/Source';
import type { RVGrip } from '../src/core/engine/rv-grip';
import { getAssetOverrides, getAssetReference, setAssetReference, setAssetOverrides } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { placementCommandFixture, type PlacementCommandFixture } from './helpers/placement-command-fixture';
import { CELL_REF_NODE_ID, OUTER_URL } from './helpers/nested-placement-fixture';
import { createVariantsRuntime, type VariantsRuntime } from '../src/plugins/variants/variants-runtime';
import { acquireRunLease } from '../src/core/hmi/rv-run-lease';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { runTransaction } from '../src/core/params/rv-param-apply';
import { fieldRejection } from '../src/core/hmi/component-commands';
import { PLACEMENT_ENABLED_WRITE_REFUSAL } from '../src/core/hmi/placement-commands';
import { commandClassOf, callClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { macroBookOf, MacroRecorder, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { AssetExecutorContext } from '../src/core/editor/rv-asset-executors';
import type { SetFieldOp } from '../src/core/hmi/scene/rv-scene-edits';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';

let w: PlacementCommandFixture | null = null, runtime: VariantsRuntime | null = null;
const releases: Array<() => void> = [];
afterEach(() => {
  releases.splice(0).forEach(off => off()); runtime?.dispose(); runtime = null;
  w?.dispose(); w = null; vi.restoreAllMocks(); resetProblemsForTests();
});
async function world(opts: Parameters<typeof placementCommandFixture>[0] = {}) {
  w = await placementCommandFixture(opts); return w;
}
async function variants(w: PlacementCommandFixture, enabled: boolean) {
  runtime = createVariantsRuntime({ viewer: () => w.viewer, documentLoadId: () => 'base-command-document' });
  await runtime.bindDocument({ userData: {} }, { applyActive: false });
  const result = runtime.create('Switch override');
  if (!('id' in result) || !result.id) throw new Error('Cannot create test variant');
  expect(await runtime.store.set(result.id, { address: '#p', component: 'AssetReference', field: 'enabled' }, enabled)).toMatchObject({ ok: true });
  expect(await runtime.activate(result.id)).toMatchObject({ ok: true });
  return runtime;
}
function assertConsumer(w: PlacementCommandFixture) {
  const reg = w.viewer.registry!, root = w.node()!;
  const sensor = reg.getByPath('Sensor', reg.getPathForNode(root)!);
  const grip = reg.getAll<RVGrip>('Grip')[0].instance;
  expect(grip.PartToGrip).toBe(sensor); expect(grip.partToGripSensor).toBe(sensor);
  expect(reg.auditIdIndex()).toEqual({ unindexed: [], stale: [], wrong: [] });
}

describe('placement.setEnabled base command', () => {
  it.each(['ui', 'mcp'] as const)('false, true, reset, undo and redo act immediately with one op/reset/DES rebind (%s)', async origin => {
    const w = await world();
    const doc = w.document, p = w.node()!;
    const sensor = w.viewer.registry!.getByPath('Sensor', w.viewer.registry!.getPathForNode(p)!);
    const reset = w.viewer.resetSimulation.bind(w.viewer);
    vi.spyOn(w.viewer, 'resetSimulation').mockImplementation(() => { assertConsumer(w); reset(); });
    releases.push(w.viewer.on('simulation-reset', () => assertConsumer(w)));
    const check = (on: boolean, count: number, ops: number) => {
      expect(w.counts()).toEqual({ resets: count, bounds: count });
      expect(doc.opCount).toBe(ops); expect(w.node()).toBe(p);
      expect(!!w.viewer.placements.instanceOf(p)).toBe(on); assertConsumer(w);
      expect(w.viewer.registry!.getByPath('Sensor', w.viewer.registry!.getPathForNode(p)!)).not.toBe(sensor);
    };
    expect(await w.run(false, origin)).toMatchObject({ ok: true }); check(false, 1, 1);
    expect(p.userData.realvirtual.AssetReference.enabled).toBe(false);
    expect(doc.ops[0]).toMatchObject({ kind: 'setField', placementEnabledAddress: '#p', value: false });
    expect(doc.ops[0].label).toBe('Set placement enabled at #p');
    await doc.undo(); check(true, 2, 0);
    expect(p.userData.realvirtual.AssetReference).not.toHaveProperty('enabled');
    await doc.redo(); check(false, 3, 1);
    expect(await w.run(true, origin)).toMatchObject({ ok: true }); check(true, 4, 2);
    expect(doc.ops[1].label).toBe('Reset placement enabled at #p');
    expect(p.userData.realvirtual.AssetReference).not.toHaveProperty('enabled');
    expect(await w.run(false, origin)).toMatchObject({ ok: true }); check(false, 5, 3);
    expect(await w.run(null, origin)).toMatchObject({ ok: true }); check(true, 6, 4);
    await doc.undo(); check(false, 7, 3);
    await doc.redo(); check(true, 8, 4);
    // No coalescing of rapid discrete switches, even with adjacent setField ops.
    expect(doc.canUndo()).toBe(true); expect(doc.ops.every(op => op.kind !== 'composite')).toBe(true);
  });

  it('omitted enabled resets to default; an unchanged default produces no op or reset', async () => {
    const w = await world({ base: false });
    expect(await w.run(undefined)).toMatchObject({ ok: true, value: { enabled: null, changed: true } });
    expect(getAssetReference(w.node()!)?.enabled).toBeUndefined();
    expect(w.viewer.placements.instanceOf(w.node()!)).not.toBeNull();
    expect(await w.run(undefined)).toMatchObject({ ok: true, value: { changed: false } });
    expect(w.document.opCount).toBe(1); expect(w.counts()).toEqual({ resets: 1, bounds: 1 });
  });

  it('failed enable rolls back the base and content before the one reset, and records nothing', async () => {
    const w = await world({ base: false, missing: true });
    const before = structuredClone(w.node()!.userData.realvirtual);
    expect(await w.run(true)).toMatchObject({ ok: false, kind: 'threw', details: { kind: 'placement-rebuild-failed' },
      reason: expect.stringContaining('placement-build-failed') });
    expect(w.node()!.userData.realvirtual).toEqual(before);
    expect(w.viewer.placements.instanceOf(w.node()!)).toBeNull();
    expect(w.document.opCount).toBe(0); expect(w.document.canUndo()).toBe(false);
    expect(w.counts()).toEqual({ resets: 1, bounds: 1 }); assertConsumer(w);
  });

  it.each(['ui', 'mcp'] as const)('changes the stored base under an active variant without changing its effective switch (%s)', async origin => {
    const w = await world({ base: false });
    const rt = await variants(w, true);
    expect(await w.run(true, origin)).toMatchObject({ ok: true });
    expect(w.node()!.userData.realvirtual.AssetReference).not.toHaveProperty('enabled');
    expect(w.viewer.placements.instanceOf(w.node()!)).not.toBeNull();
    await w.document.undo();
    expect(getAssetReference(w.node()!)?.enabled).toBe(false);
    expect(w.viewer.placements.instanceOf(w.node()!)).not.toBeNull();
    await w.document.redo();
    expect(await rt.activate(null)).toMatchObject({ ok: true });
    expect(w.viewer.placements.instanceOf(w.node()!)).not.toBeNull();
    expect(getAssetReference(w.node()!)?.enabled).toBeUndefined();
    expect(w.document.opCount).toBe(1); expect(w.counts()).toEqual({ resets: 5, bounds: 5 });
  });

  it('an OFF variant still wins after changing the base to ON; removing it reads the edited base', async () => {
    const w = await world({ base: false }); const rt = await variants(w, false);
    expect(await w.run(true)).toMatchObject({ ok: true });
    expect(w.viewer.placements.instanceOf(w.node()!)).toBeNull();
    expect(await rt.activate(null)).toMatchObject({ ok: true });
    expect(w.viewer.placements.instanceOf(w.node()!)).not.toBeNull();
    expect(w.counts()).toEqual({ resets: 3, bounds: 3 });
  });

  it('reapplies active variant fields on content first built by the base command and captures their authored bases', async () => {
    const valueKey = { address: 'p#value', component: 'Source', field: 'Interval' };
    const w = await world({ base: false, asset: asset => {
      const payload = new Object3D(); payload.name = 'Value'; setNodeId(payload, 'value');
      payload.userData.realvirtual = { ...payload.userData.realvirtual, Source: { Interval: 10 } }; asset.add(payload);
    } });
    runtime = createVariantsRuntime({ viewer: () => w.viewer, documentLoadId: () => 'base-fresh-values' });
    await runtime.bindDocument({ userData: {} }, { applyActive: false });
    const created = runtime.create('Fresh fields'); if (!('id' in created) || !created.id) throw new Error('No variant');
    expect(await runtime.store.set(created.id, valueKey, 3)).toMatchObject({ ok: true });
    expect(await runtime.activate(created.id)).toMatchObject({ ok: true });
    expect(await w.run(true)).toMatchObject({ ok: true });
    expect(w.viewer.placements.isPlacementRegistered(w.node()!)).toBe(true);
    expect(w.node('value', 'p')).not.toBeNull();
    expect(w.node('value', 'p')!.userData.realvirtual.Source.Interval).toBe(3);
    expect(runtime.store.baseOf(valueKey)).toEqual({ kind: 'value', value: 10 });
    expect(await runtime.activate(null)).toMatchObject({ ok: true });
    expect(w.node('value', 'p')!.userData.realvirtual.Source.Interval).toBe(10);
    expect(w.counts()).toEqual({ resets: 3, bounds: 3 });
  });

  it('nested switches persist on the outermost placement; reset restores the asset base and undo/redo rebuild', async () => {
    const w = await world({ outer: true, asset: (asset, url) => {
      if (url !== OUTER_URL) return;
      const child = asset.getObjectByName('Cell_1')!;
      setAssetReference(child, { ...getAssetReference(child)!, enabled: false });
    } });
    const address = `p#${CELL_REF_NODE_ID}`, child = w.node(CELL_REF_NODE_ID, 'p')!;
    expect(w.viewer.placements.instanceOf(child)).toBeNull();
    expect(await w.run(true, 'ui', address)).toMatchObject({ ok: true });
    expect(getAssetOverrides(w.node()!)?.byAddress[`#${CELL_REF_NODE_ID}`]).toEqual({ AssetReference: { enabled: true } });
    expect(w.viewer.placements.instanceOf(child)).not.toBeNull();
    expect(w.document.ops[0]).toMatchObject({ kind: 'setField', componentType: 'AssetOverrides', placementEnabledAddress: address });
    expect(await w.run(null, 'ui', address)).toMatchObject({ ok: true });
    expect(w.viewer.placements.instanceOf(child)).toBeNull();
    await w.document.undo(); expect(w.viewer.placements.instanceOf(child)).not.toBeNull();
    await w.document.redo(); expect(w.viewer.placements.instanceOf(child)).toBeNull();
    expect(w.counts()).toEqual({ resets: 4, bounds: 4 });
  });

  it('a target child OFF assignment beats an outer ON override while the base command builds its parent', async () => {
    const w = await world({ outer: true, base: false, document: (_doc, p) => {
      setAssetOverrides(p, { byAddress: { [`#${CELL_REF_NODE_ID}`]: { AssetReference: { enabled: true } } } });
    } });
    runtime = createVariantsRuntime({ viewer: () => w.viewer, documentLoadId: () => 'nested-base' });
    await runtime.bindDocument({ userData: {} }, { applyActive: false });
    const created = runtime.create('Child off'); if (!('id' in created) || !created.id) throw new Error('No variant');
    expect(await runtime.store.set(created.id, { address: `p#${CELL_REF_NODE_ID}`, component: 'AssetReference', field: 'enabled' }, false)).toMatchObject({ ok: true });
    expect(await runtime.activate(created.id)).toMatchObject({ ok: true });
    const build = vi.spyOn(w.viewer.bakeRegistry, 'instantiate');
    expect(await w.run(true)).toMatchObject({ ok: true });
    const child = w.node(CELL_REF_NODE_ID, 'p')!;
    expect(w.viewer.placements.instanceOf(child)).toBeNull();
    expect(build.mock.calls.filter(([, root]) => root === child)).toHaveLength(0);
    expect(await runtime.activate(null)).toMatchObject({ ok: true });
    expect(w.viewer.placements.instanceOf(child)).not.toBeNull();
  });

  it('refuses unknown addresses and ordinary nodes with named kinds and no side effects', async () => {
    const w = await world();
    expect(w.node('consumer')).not.toBeNull();
    expect(getAssetReference(w.node('consumer')!)).toBeNull();
    for (const [address, kind] of [['#unknown', 'placement-address-unknown'], ['#consumer', 'placement-not-reference']]) {
      expect(await w.run(false, 'mcp', address)).toMatchObject({ ok: false, kind: 'disabled', details: { kind } });
    }
    expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
  });

  it.each(['ui', 'mcp'] as const)('refuses missing addresses before lookup even with a selected placement (%s)', async origin => {
    const w = await world();
    w.viewer.selectionManager.selectPaths([w.viewer.registry!.getPathForNode(w.node()!)!]);
    const before = structuredClone(w.node()!.userData.realvirtual);
    const find = vi.spyOn(w.viewer.registry!, 'findNodeForUser');
    const lookup = vi.spyOn(w.viewer.registry!, 'getNodeByAddress');
    for (const args of [{}, { address: undefined }, { address: null }, { address: '' }, { address: '  ' }]) {
      expect(await w.registry.execute('placement.setEnabled', { ...args, enabled: false }, { viewer: w.viewer, origin }))
        .toMatchObject({ ok: false, kind: 'disabled', details: { kind: 'placement-address-required' } });
    }
    expect(find).not.toHaveBeenCalled(); expect(lookup).not.toHaveBeenCalled();
    expect(w.node()!.userData.realvirtual).toEqual(before);
    expect(w.viewer.placements.instanceOf(w.node()!)).not.toBeNull();
    expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
  });

  it('refuses embedded provenance and never asks the source to build', async () => {
    const w = await world({ embedded: true }); const build = vi.spyOn(w.viewer.bakeRegistry, 'instantiate');
    expect(await w.run(false)).toMatchObject({ ok: false, details: { kind: 'placement-embedded-not-switchable' } });
    expect(build).not.toHaveBeenCalled(); expect(w.document.opCount).toBe(0);
  });

  it('refuses a foreign/transient document before writing its base', async () => {
    const w = await world(); vi.spyOn(w.scene, 'isTransient').mockReturnValue(true);
    expect(await w.run(false, 'mcp')).toMatchObject({ ok: false, details: { kind: 'placement-read-only' },
      reason: expect.stringContaining('writable owned document') });
    expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
  });

  it('refuses an unsaved live planner drop rather than inventing an AssetReference', async () => {
    const w = await world(); delete w.node()!.userData.realvirtual.AssetReference;
    expect(await w.run(false)).toMatchObject({ ok: false, details: { kind: 'placement-reference-not-authored' }, reason: expect.stringContaining('Save the live planner placement') });
    expect(w.node()!.userData.realvirtual).not.toHaveProperty('AssetReference');
    expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
  });

  it.each(['ui', 'mcp'] as const)('honours the read-only document and inspector gate for %s', async origin => {
    const w = await world();
    const unlock = setViewLockPolicy({ readOnlyInspector: true });
    releases.push(unlock);
    expect(await w.run(false, origin)).toMatchObject({ ok: false, kind: 'disabled', details: { kind: 'placement-read-only' },
      reason: 'placement-read-only: The inspector is read-only.' });
    unlock();
    Object.defineProperty(w.project.backend, 'writable', { configurable: true, value: false });
    expect(await w.run(false, origin)).toMatchObject({ ok: false, details: { kind: 'placement-read-only' } });
    expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
  });

  it('refuses a run lease or occupied apply lock before any op or reset', async () => {
    const w = await world();
    const lease = acquireRunLease('test', 'experiment-test')!; releases.push(() => lease.release());
    expect(await w.run(false)).toMatchObject({ ok: false, details: { kind: 'apply-in-progress' } }); lease.release();
    let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const transaction = runTransaction({ viewer: w.viewer, documentLoadId: () => 'test', signal: () => new AbortController().signal }, async () => {
      entered(); await gate; return { ok: true };
    });
    try {
      await ready;
      expect(await w.run(false)).toMatchObject({ ok: false, details: { kind: 'apply-in-progress' } });
      expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
    } finally { release(); await transaction; }
  });

  it('refuses invalid enabled types and a busy document by name', async () => {
    const w = await world();
    expect(await w.registry.execute('placement.setEnabled', { address: '#p', enabled: 'false' }, { viewer: w.viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, details: { kind: 'placement-enabled-invalid' } });
    vi.spyOn(w.scene, 'acceptsOps', 'get').mockReturnValue(false);
    expect(await w.run(false)).toMatchObject({ ok: false, details: { kind: 'placement-document-unavailable' } });
    expect(w.document.opCount).toBe(0);
  });

  it.each(['ui', 'mcp'] as const)('generic fields refuse enabled writes and name the awaited command (%s)', async origin => {
    const w = await world(), node = w.node()!, path = w.viewer.registry!.getPathForNode(node)!;
    expect(fieldRejection('AssetReference', 'enabled', false, node.userData.realvirtual.AssetReference)).toContain('placement.setEnabled');
    expect(await w.registry.execute('component.setFields', { path, type: 'AssetReference', props: '{"enabled":false}' }, { viewer: w.viewer, origin }))
      .toMatchObject({ ok: true, value: { applied: {}, rejected: [{ field: 'enabled', reason: expect.stringContaining('placement.setEnabled') }] } });
    expect(node.userData.realvirtual.AssetReference).not.toHaveProperty('enabled');
    const overlay = new RvExtrasEditorPlugin();
    (overlay as unknown as { _viewer: unknown })._viewer = w.viewer;
    expect(overlay.updateOverlayField(path, 'AssetReference', 'enabled', false)).toBe(false);
    expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
  });

  it('direct generic document ops also refuse before changing enabled or recording history', async () => {
    const w = await world();
    await expect(w.document.applyOp({ id: 'op_unawaited_switch', ts: 1, schemaV: 1, kind: 'setField',
      nodePath: w.viewer.registry!.getPathForNode(w.node()!)!, componentType: 'AssetReference', fieldName: 'enabled', value: false, prev: undefined }))
      .rejects.toThrow(PLACEMENT_ENABLED_WRITE_REFUSAL);
    expect(w.document.opCount).toBe(0); expect(w.viewer.placements.instanceOf(w.node()!)).not.toBeNull();
  });

  it.each(['normalization', 'key order', 'metadata', 'replacement'])('generic override ops cannot hide enabled behind %s changes', async shape => {
    const before = { assetId: 'tool', metadata: { a: 1 } };
    const after = shape === 'replacement' ? { assetId: 'other', enabled: false }
      : shape === 'key order' ? { enabled: false, metadata: { a: 1 }, assetId: 'tool' }
      : { ...before, enabled: false, ...(shape === 'normalization' ? { embedded: false } : { metadata: { a: 1 } }) };
    const prev = { '#socket': { AssetReference: before } }, value = { '#socket': { AssetReference: after } };
    const w = await world({ document: (_doc, p) => setAssetOverrides(p, { byAddress: prev }) });
    const owner = w.node()!, path = w.viewer.registry!.getPathForNode(owner)!;
    const instance = w.viewer.placements.instanceOf(owner);
    await expect(w.document.applyOp({ id: `bypass-${shape}`, ts: 1, schemaV: 1, kind: 'setField',
      nodePath: path, componentType: 'AssetOverrides', fieldName: 'byAddress', value, prev }))
      .rejects.toThrow(PLACEMENT_ENABLED_WRITE_REFUSAL);
    expect(getAssetOverrides(owner)?.byAddress).toEqual(prev);
    expect(w.viewer.placements.instanceOf(owner)).toBe(instance);
    expect(w.document.opCount).toBe(0); expect(w.counts()).toEqual({ resets: 0, bounds: 0 });
  });

  it('generic inspector field/component/node resets refuse before pruning the overlay or writing an op', async () => {
    const w = await world(); expect(await w.run(false)).toMatchObject({ ok: true });
    const overlay = new RvExtrasEditorPlugin(), path = w.viewer.registry!.getPathForNode(w.node()!)!;
    const internals = overlay as unknown as { _viewer: unknown; _overlay: unknown };
    internals._viewer = w.viewer;
    const record = { nodes: { [path]: { AssetReference: { enabled: false } } } };
    internals._overlay = record;
    const before = structuredClone(record);
    for (const reset of [() => overlay.resetField(path, 'AssetReference', 'enabled'),
      () => overlay.resetComponent(path, 'AssetReference'), () => overlay.resetNode(path)]) {
      reset(); expect(overlay.lastRefusal).toContain('placement.setEnabled'); expect(record).toEqual(before);
      expect(w.document.opCount).toBe(1); expect(w.viewer.placements.instanceOf(w.node()!)).toBeNull();
      expect(w.counts()).toEqual({ resets: 1, bounds: 1 });
    }
  });

  it('asset executor uses the same switch op and inverse with one reset each', async () => {
    const w = await world();
    const executor = new AssetExecutorContext(w.viewer);
    const op: SetFieldOp = { id: 'op_asset_switch', ts: 1, schemaV: 1, kind: 'setField',
      nodePath: w.viewer.registry!.getPathForNode(w.node()!)!, componentType: 'AssetReference', fieldName: 'enabled',
      value: false, prev: undefined, placementEnabledAddress: '#p' };
    try {
      await executor.applyForward(op); expect(w.viewer.placements.instanceOf(w.node()!)).toBeNull(); assertConsumer(w);
      await executor.applyInverse(op); expect(w.viewer.placements.instanceOf(w.node()!)).not.toBeNull(); assertConsumer(w);
      expect(w.counts()).toEqual({ resets: 2, bounds: 2 });
    } finally { executor.dispose(); }
  });

  it('records an explicit address/default macro line and replays through the command after selection changes', async () => {
    const w = await world({ base: false }), recorder = new MacroRecorder();
    const book = macroBookOf(w.document); recorder.start(w.document, book, 'switch', { name: 'Layout' });
    const path = w.viewer.registry!.getPathForNode(w.node()!)!;
    try {
      const recorded = await runCommandStep({ command: 'placement.setEnabled', args: { address: path },
        registry: w.registry, viewer: w.viewer, recorder, doc: w.document });
      expect(recorded.recorded).toBe(true); expect(recorded.outcome.status).toBe('ok');
      const line = book.macros.get('switch')!.steps[0] as RvMacroCommandStep;
      expect(line).toMatchObject({ command: 'placement.setEnabled', args: { address: '#p', enabled: null } });
      recorder.stop(); await w.document.undo();
      w.viewer.selectionManager.selectPaths([w.viewer.registry!.getPathForNode(w.node('consumer')!)!]);
      expect(await runCommandStep({ command: line.command, args: line.args, record: false,
        registry: w.registry, viewer: w.viewer, recorder, doc: w.document })).toMatchObject({ outcome: { status: 'ok' }, recorded: false });
      expect(w.viewer.placements.instanceOf(w.node()!)).not.toBeNull();
      expect(w.counts()).toEqual({ resets: 3, bounds: 3 });
    } finally { recorder._resetForTest(); }
  });

  it('has a public lazy descriptor and CONNECT edit class for direct, wrapped and batch calls', async () => {
    const w = await world(), desc = w.registry.get('placement.setEnabled')!;
    expect(desc).toMatchObject({ available: true, macro: true, readOnly: false, toolClass: 'edit', scope: 'none' });
    expect(desc.eagerImpl).toBeUndefined(); expect(commandClassOf(desc)).toBe('edit');
    const classify = (id: string) => id === desc.id ? commandClassOf(desc) : undefined;
    const call = { command: desc.id, args: { address: '#p', enabled: false } };
    expect(callClassOf('web_execute', call, classify, () => undefined, 'file')).toBe('edit');
    expect(callClassOf('web_execute', { kwargs: JSON.stringify(call) }, classify, () => undefined, 'file')).toBe('edit');
    expect(callClassOf('web_batch', { steps: [call] }, classify, () => undefined, 'file')).toBe('edit');
  });
});
