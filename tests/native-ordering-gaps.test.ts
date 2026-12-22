// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import type { RvExecutor } from '../src/core/ops/rv-unified-executors';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { RvDocument } from '../src/core/ops/rv-document';
import { replayNativeByteFields } from '../src/core/ops/rv-native-byte-replay';
import { hasNativeEditOp, intakeNativeEditIfPresent } from '../src/core/ops/rv-native-op-check';
import { decodedKeys } from '../src/core/engine/rv-native-byte-inventory';
import { carryNativeByteKeys } from '../src/core/engine/rv-native-byte-links';
import { hasNativeByteInput, hasNativeGlb,
  intakeNativeBytesIfPresent, intakeNativeGlbIfPresent } from '../src/core/engine/rv-native-byte-admission';
import { CommandRegistry, type CommandDescriptor } from '../src/core/hmi/rv-command-registry';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { nativeByteGlb, nativeByteMacro } from './helpers/native-byte-glb';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';

const h = vi.hoisted(() => ({ forward: vi.fn(), bytes: vi.fn(), glb: vi.fn(), headless: vi.fn() }));
vi.mock('../src/core/hmi/scene/rv-scene-executors', () => ({ applyForward: h.forward, applyInverse: vi.fn() }));
vi.mock('../src/core/engine/rv-native-byte-intake', async original => ({
  ...await original<typeof import('../src/core/engine/rv-native-byte-intake')>(), intakeNativeBytes: h.bytes, intakeNativeGlb: h.glb,
}));
vi.mock('../src/core/engine/rv-native-headless-command', () => ({ refuseHeadlessNativeCommand: h.headless }));

// Preloading does not remove any production import() boundary. The final cold
// store test deliberately resets modules and retains its original import order.
await Promise.all([
  import('../src/core/engine/rv-native-byte-intake'),
  import('../src/core/project/rv-native-headless-result'),
  import('../src/core/project/rv-native-grants'),
]);

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
function field(fieldName = 'Code', value: unknown = 'next'): RvOp {
  return { id: `op-${fieldName}`, schemaV: 1, ts: 1, origin: 'editor', kind: 'setField', nodePath: 'Asset/Family',
    componentType: 'ParametricComponent', fieldName, value, prev: 'previous' } as RvOp;
}
function world(runtime = 'Sandbox') {
  const root = new Group(), family = new Group(); root.add(family);
  family.userData.realvirtual = { ParametricComponent: { Runtime: runtime, Code: 'initial' } };
  const getNode = vi.fn(() => family);
  const viewer = { documentOpenId: 31, currentModelRoot: root, registry: { getNode },
    modes: { activeMode: 'hmi' }, selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) } } as unknown as RVViewer;
  return { viewer, family, root, getNode };
}
function document(executor: RvExecutor) {
  return new RvDocument({ id: 'ordering', name: 'Ordering', mode: 'asset', executor });
}
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.useRealTimers(); setActiveAssetContext(null); clearAllProblems(); });

describe('native ordering: synchronous paths and stale openings', () => {
  it('1: a Sandbox field log returns no promise and starts no replay', () => {
    const { viewer } = world();
    expect(replayNativeByteFields(viewer, [field()])).toBeUndefined();
    expect(h.forward).not.toHaveBeenCalled(); expect(h.bytes).not.toHaveBeenCalled();
  });

  it.each(['opening', 'root', 'generation'])('1: a composite stops after the awaited op when %s changes', async changed => {
    const { viewer, getNode } = world('Three'), gate = deferred();
    let generation = 1;
    h.forward.mockImplementationOnce(() => gate.promise);
    const pending = replayNativeByteFields(viewer, [{ kind: 'composite', schemaV: 1, label: 'Batch', id: 'batch', ts: 1, origin: 'editor',
      ops: [field(), field('Runtime', 'Three')] } as RvOp], () => generation === 1);
    expect(h.forward).toHaveBeenCalledTimes(1);
    if (changed === 'opening') Object.assign(viewer, { documentOpenId: 32 });
    if (changed === 'root') Object.assign(viewer, { currentModelRoot: new Group() });
    if (changed === 'generation') generation++;
    getNode.mockClear(); gate.resolve(); await pending;
    expect(h.forward).toHaveBeenCalledTimes(1); expect(getNode).not.toHaveBeenCalled();
    expect(h.bytes).not.toHaveBeenCalled();
  });

  it('2/3: code-free tree and GLB inventories neither import nor return a promise', () => {
    const { root } = world();
    expect(intakeNativeBytesIfPresent(31, { root }, true)).toBeUndefined();
    expect(intakeNativeGlbIfPresent(31, nativeByteGlb('sandbox', { runtime: 'Sandbox' }))).toBeUndefined();
    expect(h.bytes).not.toHaveBeenCalled(); expect(h.glb).not.toHaveBeenCalled();
  });

  it('2/3: a superseded lazy intake does not admit bytes into either opening', async () => {
    const { root } = world('Three');
    let current = true;
    const bytes = intakeNativeBytesIfPresent(31, { root }, true, () => current);
    const glb = intakeNativeGlbIfPresent(31, nativeByteGlb('native'), undefined, () => current);
    current = false;
    await Promise.all([bytes, glb]);
    expect(h.bytes).not.toHaveBeenCalled(); expect(h.glb).not.toHaveBeenCalled();
  });

  it.each([undefined, () => undefined])('4: replay finalisation follows endReplay in the same tick without a pending hook', async hook => {
    const events: string[] = [];
    const doc = document({ applyForward: async () => {}, applyInverse: async () => {},
      endReplay: () => events.push('end'), afterByteReplay: hook });
    doc.subscribe(() => events.push('notify'));
    const pending = doc.replayOps([]);
    expect(events).toEqual(['end', 'notify']);
    await pending;
  });

  it.each(['throw', 'reject'])('4: a hook %s cannot prevent history or subscriber notification', async mode => {
    const events: string[] = [];
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const doc = document({ applyForward: async () => {}, applyInverse: async () => {},
      endReplay: () => events.push('end'), afterByteReplay: () => {
        if (mode === 'throw') throw new Error('intake failed');
        return Promise.reject(new Error('intake failed'));
      } });
    doc.onHistoryChange(() => events.push('history')); doc.subscribe(() => events.push('notify'));
    await doc.replayOps([field()]);
    expect(events).toEqual(['end', 'history', 'notify']); expect(doc.opCount).toBe(1);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('after replay failed'), expect.any(Error));
    expect(getProblems()).toContainEqual(expect.objectContaining({ code: 'parametric-generation-failed',
      detail: expect.stringContaining('intake failed') }));
  });

  it('4: timeout replay also announces applied history after hook rejection (virtual clock only)', async () => {
    vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => {});
    const events: string[] = [], arrived = deferred<boolean>();
    const doc = document({ applyForward: async () => {}, applyInverse: async () => {},
      afterByteReplay: () => Promise.reject(new Error('intake failed')) });
    doc.onHistoryChange(() => events.push('history'));
    await doc.replayOps([field()], { gate: { needsWait: () => true, wait: () => arrived.promise }, waitBudgetMs: 0 });
    await vi.advanceTimersByTimeAsync(0); await doc.whenIdle();
    expect(doc.opCount).toBe(1); expect(events).toContain('history');
    expect(getProblems()).toContainEqual(expect.objectContaining({ code: 'parametric-generation-failed',
      detail: expect.stringContaining('intake failed') }));
  });

  it('reports consent-required from a replay hook while completing finalisation', async () => {
    const events: string[] = [];
    const error = { code: 'consent-required', requestId: 'replay', keys: ['unknown'], openId: 31 };
    const doc = document({ applyForward: async () => {}, applyInverse: async () => {}, afterByteReplay: () => { throw error; } });
    doc.onHistoryChange(() => events.push('history')); doc.subscribe(() => events.push('notify'));
    await doc.replayOps([field()]);
    expect(events).toEqual(['history', 'notify']); expect(doc.opCount).toBe(1);
    expect(getProblems()).toContainEqual(expect.objectContaining({ code: 'consent-required',
      id: 'parametric-generation:consent-required:31' }));
  });

  it('6: a normal headless command rejects and emits completion before the call returns', async () => {
    const registry = new CommandRegistry(), run = vi.fn(), done = vi.fn();
    const descriptor: CommandDescriptor = { id: 'ordinary', label: 'Ordinary', scope: 'none', readOnly: true,
      available: true, unavailableReason: 'Unavailable', argsSchema: {},
      eagerImpl: { enabled: () => true, run }, impl: async () => ({ enabled: () => true, run }) };
    registry.register(descriptor); registry.onExecuted(done);
    const pending = registry.execute('ordinary', {}, { origin: 'ui' });
    expect(done).toHaveBeenCalledTimes(1); expect(h.headless).not.toHaveBeenCalled();
    registry.attachViewer(world().viewer);
    expect(await pending).toMatchObject({ ok: false, kind: 'invisible' }); expect(run).not.toHaveBeenCalled();
  });

  it('6: a native headless join never starts a command on a viewer attached during it', async () => {
    const registry = new CommandRegistry(), gate = deferred(), entered = deferred(), run = vi.fn();
    registry.register({ id: 'editor.parametricDraft', label: 'Draft', scope: 'none', available: true,
      unavailableReason: 'Unavailable', readOnly: false, argsSchema: {},
      eagerImpl: { enabled: () => true, run }, impl: async () => ({ enabled: () => true, run }) });
    h.headless.mockImplementationOnce(() => { entered.resolve(); return gate.promise; });
    const pending = registry.execute('editor.parametricDraft', { definition: { Runtime: 'Three', Code: 'native' } }, { origin: 'ui' });
    await entered.promise; registry.attachViewer(world('Three').viewer); gate.resolve();
    expect(await pending).toMatchObject({ ok: false, kind: 'invisible' }); expect(run).not.toHaveBeenCalled();
  });

  it('additional edit hooks: ordinary and Sandbox composite edits return synchronously', () => {
    const { viewer } = world(), executor = new RvUnifiedExecutor(viewer, 'scene');
    const op = { kind: 'composite', schemaV: 1, label: 'Batch', id: 'batch', ts: 1, origin: 'editor', ops: [field(), field('Runtime', 'Sandbox')] } as RvOp;
    expect(hasNativeEditOp(viewer, op)).toBe(false);
    expect(executor.beforeEdit(op)).toBeUndefined(); expect(executor.afterByteReplay()).toBeUndefined();
    expect(intakeNativeEditIfPresent(31, { Runtime: 'Sandbox', Code: 'sandbox' }, {}, () => true, [])).toBeUndefined();
  });

  it('additional applyOp hook: the executor starts in the first existing queue microtask', async () => {
    const forward = vi.fn(async () => {}), doc = document({ applyForward: forward, applyInverse: async () => {} });
    const pending = doc.applyOp(field());
    await Promise.resolve(); expect(forward).toHaveBeenCalledTimes(1); await pending;
  });

  it.each(['opening', 'root', 'generation'])('an edit rechecks %s after its admission promise resumes the document queue', async changed => {
    const { viewer } = world('Three'), gate = deferred(), forward = vi.fn(async () => {});
    const executor = new RvUnifiedExecutor(viewer, 'scene');
    const doc = document({ captureEdit: () => executor.captureEdit(), beforeEdit: () => gate.promise,
      applyForward: forward, applyInverse: async () => {} });
    const pending = doc.applyOp(field());
    const rejected = expect(pending).rejects.toThrow('The editing document changed');
    if (changed === 'opening') Object.assign(viewer, { documentOpenId: 32 });
    if (changed === 'root') Object.assign(viewer, { currentModelRoot: new Group() });
    if (changed === 'generation') Object.assign(viewer, { _loadGeneration: 2 });
    gate.resolve(); await rejected;
    expect(forward).not.toHaveBeenCalled(); expect(doc.opCount).toBe(0);
    doc.dispose();
  });

  it('additional clone/compose metadata is carried synchronously', () => {
    const { root } = world(), clone = root.clone(); decodedKeys.set(root, ['computed-native-key']);
    expect(carryNativeByteKeys(root, clone)).toBeUndefined();
    expect(hasNativeByteInput({ root: clone })).toBe(true);
  });

  it('the synchronous predicate includes loaded macro runtime writes and primitive carriers', () => {
    const sandbox = nativeByteGlb('sandbox', { runtime: 'Sandbox' });
    expect(hasNativeGlb(sandbox)).toBe(false);
    expect(hasNativeGlb(nativeByteGlb('native', { carrier: 'primitives' }))).toBe(true);
    expect(hasNativeByteInput({ macros: [nativeByteMacro('editor.setField', {
      path: 'Asset/Family', componentType: 'ParametricComponent', fieldName: 'Runtime', valueJson: '"Three"',
    })], resolve: () => world().family })).toBe(true);
  });

  it('additional creation/save bookkeeping stays synchronous before lazy grants load and keeps the empty intent', async () => {
    vi.resetModules();
    const state = await import('../src/core/project/rv-native-document-state');
    expect(state.completeGeneratedEmptyOpening(800001)).toBeUndefined();
    expect(state.completeNativeDocumentSave(800001)).toBeUndefined();
    const { nativeGrants } = await import('../src/core/project/rv-native-grants');
    expect(nativeGrants.inspectOpening(800001).status).toBe('always');
    nativeGrants.closeOpening(800001);
  });
});
