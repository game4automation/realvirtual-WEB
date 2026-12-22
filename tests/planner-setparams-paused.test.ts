// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Browser regression: the production command, document executor, cache and
 * planner swap; the loader and simulation clock are controlled like the
 * parametric-placement and planner-commands-undo fixtures. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three';
import type { BakedAsset } from '../src/core/engine/rv-bake-chunk';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import '../src/core/engine/rv-scene-loader';
import { setupPlanner, internals, flush, GLB_ENTRY, type PlannerHarness } from './_layout-planner-async-harness';
import { ModelCache } from '../src/core/engine/rv-model-cache';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { resolveFamilyInputs } from '../src/core/engine/rv-parametric-family';
import { computeCodeHash } from '../src/core/engine/rv-parametric-hash';
import { parametricPlacementGate, requestParametricGeneratorConsent } from '../src/core/engine/rv-parametric-consent';
import { byteOriginOf, carryByteOrigin, classifyByteOrigin, createDocumentUrl, restoreCodeOrigin } from '../src/core/engine/rv-script-trust';
import { digestOfBytes } from '../src/core/share/rv-share-trust-store';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { clearCadGlbCache } from '../src/core/import/rv-cad-glb-cache';
import { RvDocument } from '../src/core/ops/rv-document';
import { applyForward, applyInverse } from '../src/core/hmi/scene/rv-scene-executors';
import type { RvSceneOp } from '../src/core/ops/rv-unified-ops';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry, type CommandOrigin, type ExecuteOptions } from '../src/core/hmi/rv-command-registry';
import { commandResultJson } from '../src/core/hmi/rv-command-context';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { clearDeferredPlacements, flushDeferredPlacements, familiesOfPlacement, rematerialize, setPlacementParams } from '../src/plugins/layout-planner/planner-parametric';
import { ParametricEditStore, parametricStoreFor } from '../src/core/editor/rv-parametric-edit-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { regenerateParametric, clearDeferredRegenerations, flushDeferredRegenerations } from '../src/core/editor/rv-parametric-regenerate';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { _resetCodeConsentForTests, registerCodeConsentHost, pendingCodeConsent,
  answerCodeConsent, requestScriptCodeConsent, setCodeConsent, scriptOriginConsentKey } from '../src/core/project/rv-code-consent';

const sceneStore = vi.hoisted(() => ({ value: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => sceneStore.value }));
// Public command deadline, intentionally independent of the implementation so
// this regression also loads on the unfixed base and fails on the hanging call.
const COMMAND_DEADLINE_MS = 90_000;
const FAMILY_URL = new URL('https://foreign.example/family.glb');
const FAMILY_KEY = scriptOriginConsentKey(FAMILY_URL.origin);
let lease: Awaited<ReturnType<typeof createDocumentUrl>> | undefined;
const CODE = `function generate(v) { return { instances: [{ part: 'Body', name: 'Body',
  positionMm: [v.L, 0, 0] }], nodes: [], messages: [] }; }`;
let codeHash = '', bakedHash = '';
function asset(): Group {
  const root = new Group(); root.name = 'Conveyor';
  const family = new Group(); family.name = 'Family';
  family.userData.realvirtual = { ParametricComponent: { ApiVersion: 1, Runtime: 'Sandbox',
    Code: CODE, CodeHash: codeHash, BakedInputHash: bakedHash, Values: { L: 100 },
    Params: [{ Name: 'L', Type: 'number', Unit: 'mm', Default: 100 }] } };
  setNodeId(family, 'p5-family');
  const parts = new Group(); parts.name = '_Parts';
  const body = new Mesh(new BoxGeometry(10, 10, 10), new MeshStandardMaterial()); body.name = 'Body';
  parts.add(body);
  const generated = new Group(); generated.name = '_Generated'; generated.add(body.clone());
  family.add(parts, generated); root.add(family); return root;
}
let harness: PlannerHarness | undefined, offHost: (() => void) | undefined;
beforeEach(async () => {
  localStorage.removeItem('rv-layout-autosave'); _resetCodeConsentForTests();
  await clearCadGlbCache(); codeHash = await computeCodeHash(CODE);
  bakedHash = (await resolveFamilyInputs(asset().children[0])).inputHash;
});
afterEach(async () => {
  clearDeferredPlacements(); clearDeferredRegenerations(); offHost?.(); offHost = undefined;
  harness?.plugin.setActive(false); harness?.plugin.placements.clearDocument(); harness = undefined;
  setActiveEditTarget(null); sceneStore.value = null; _resetCodeConsentForTests();
  lease?.release(); lease = undefined;
  vi.useRealTimers(); vi.restoreAllMocks(); await clearCadGlbCache();
});
async function boot() {
  const h = harness = setupPlanner();
  const clock = { state: 'paused', desControl: null }, time = { simTime: 0 };
  Object.assign(h.viewer, { runtime: clock });
  Object.defineProperty(h.viewer, 'simTime', { get: () => time.simTime, configurable: true });
  const viewer = h.viewer as unknown as RVViewer;
  // Swaps read the production selection snapshot, including its resolved nodes.
  const selectionSnapshot = h.viewer.selectionManager.getSnapshot;
  h.viewer.selectionManager.getSnapshot = () => {
    const snapshot = selectionSnapshot();
    return { ...snapshot, nodes: snapshot.selectedPaths.flatMap(path => {
      const node = h.viewer.registry.getNode(path); return node ? [node] : [];
    }) };
  };
  const lookup = h.viewer.getPlugin.getMockImplementation();
  h.viewer.getPlugin.mockImplementation(((id: string) => id === 'layout-planner' ? h.plugin : lookup?.(id)) as never);
  let decodeGate: Promise<void> | undefined, entered = false;
  // Model a cached foreign response. Every decode, including a variant, checks the bytes behind the blob URL.
  const bytes = await objectToGlb(asset());
  const digest = await digestOfBytes(bytes);
  if (!digest) throw new Error('Missing fixture digest');
  const cached = new Blob([bytes]);
  restoreCodeOrigin(cached, { ...classifyByteOrigin(FAMILY_URL.href), digest }, FAMILY_URL.href);
  carryByteOrigin(bytes, byteOriginOf(cached));
  lease = await createDocumentUrl(new Uint8Array(bytes), {
    manifest: byteOriginOf(bytes), closed: false, releases: new Set(),
  });
  const entry = { ...GLB_ENTRY, glbUrl: lease.url };
  const cache = new ModelCache({ parseAsync: async () => {
    const gate = decodeGate; decodeGate = undefined;
    if (gate) { entered = true; await gate; }
    return { scene: asset() };
  } } as unknown as GLTFLoader, {
    pickPort: () => createPickBuildPort({ createWorker: () => null }),
    canRunParametricGenerator: parametricPlacementGate(viewer),
  });
  h.plugin.placements.setModelCache(cache);
  h.plugin.store.addCatalogDirect('test://p5', { version: '1.0', name: 'P5', entries: [entry] });
  await internals(h.plugin)._catalogsLoaded; await flush();
  const ctx = { viewer };
  const doc = new RvDocument({ id: 'p5', name: 'P5', mode: 'scene', executor: {
    applyForward: op => applyForward(op as RvSceneOp, ctx), applyInverse: op => applyInverse(op as RvSceneOp, ctx),
  } });
  sceneStore.value = { applyOp: doc.applyOp.bind(doc), withTransaction: doc.withTransaction.bind(doc) };
  const registry = new CommandRegistry(); ensurePlannerCommandsRegistered(registry);
  const id = await h.plugin.placeComponent(entry, [0, 0, 0]);
  // placeComponent emits its add op detached. Drain it before measuring history
  // or installing a queue blocker; a microtask flush cannot await lazy executors.
  await doc.runExclusive(async () => {});
  expect(doc.opCount).toBe(1);
  const root = () => h.plugin.getPlacedRootById(id)!;
  const family = () => familiesOfPlacement(root())[0].node;
  const command = (L: number, origin: CommandOrigin = 'mcp', signal?: AbortSignal) =>
    registry.execute('layout.setParams', { id, values: { L } }, { viewer, origin, signal });
  offHost = registerCodeConsentHost('script'); // Deliberately never answers.
  const stall = () => {
    let release!: () => void;
    decodeGate = new Promise<void>(resolve => { release = resolve; }); entered = false;
    return { release, entered: () => entered };
  };
  return { h, viewer, cache, doc, registry, id, root, family, command, clock, time, stall, entry };
}
async function bounded<T>(promise: Promise<T>, ms = 2000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('setParams hung behind consent')), ms);
  })]); } finally { clearTimeout(timer); }
}

describe('layout.setParams at standstill (plan-2427 Phase 5)', () => {
  it.each(['mcp', 'shortcut', 'signal', undefined] as const)('%s refuses foreign uncached Sandbox code without a human, then the next request completes', async origin => {
    const w = await boot(), old = w.root(), before = w.doc.opCount;
    // Omit origin at runtime to cover callers outside the typed registry API.
    const command = (L: number) => w.registry.execute('layout.setParams', { id: w.id, values: { L } },
      { viewer: w.viewer, ...(origin === undefined ? {} : { origin }) } as ExecuteOptions);
    expect(byteOriginOf(old).originClass).toBe('foreign-or-unknown');
    expect(w.cache.getParametricStats().generatorRuns).toBe(0);
    // The first non-interactive case loads the command path, then the Sandbox for its retry.
    // A cold decode/bake is not subject to a two-second product deadline.
    expect(await bounded(command(211), 10_000)).toMatchObject({ ok: false, kind: 'consent-required',
      reason: 'Parametric generator consent is required. Allow code in the viewer, then retry the command.',
      requestId: expect.any(String), keys: expect.any(Array) });
    expect(w.root()).toBe(old); expect(pendingCodeConsent()).toBeNull();
    expect(w.doc.opCount).toBe(before);
    expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 100 });
    // A later Always is a grant for a retry, never a continuation of the refused edit.
    const dialog = requestParametricGeneratorConsent(byteOriginOf(old), w.viewer);
    await vi.waitFor(() => expect(pendingCodeConsent()).not.toBeNull());
    answerCodeConsent(pendingCodeConsent()!.id, true, true);
    await dialog;
    expect(w.root()).toBe(old); expect(w.cache.getParametricStats().generatorRuns).toBe(0);
    expect(await bounded(command(312), 10_000)).toMatchObject({ ok: true, value: { status: 'applied', values: { L: 312 } } });
    expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 312 });
  });
  // Red on 628f5be7e: UI commands refuse before requesting this existing dialog.
  it('ui requests the existing consent dialog and a grant applies the edit in the same command run', async () => {
    const w = await boot(), old = w.root(), before = w.doc.opCount;
    let settled = false;
    const result = w.command(212, 'ui').then(result => { settled = true; return result; });
    await vi.waitFor(() => expect(pendingCodeConsent()).toMatchObject({ kind: 'script', scope: w.viewer }));
    expect(settled).toBe(false); expect(w.root()).toBe(old); expect(w.doc.opCount).toBe(before);
    expect(w.cache.getParametricStats().generatorRuns).toBe(0);
    // Allow once: the preview and final swap must reuse this single decision.
    answerCodeConsent(pendingCodeConsent()!.id, true);
    expect(await bounded(result, 10_000)).toMatchObject({ ok: true, value: { status: 'applied', values: { L: 212 } } });
    expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 212 });
    expect(w.doc.opCount).toBe(before + 1); expect(pendingCodeConsent()).toBeNull();
    await w.doc.undo(); await flush();
    await vi.waitFor(() => expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 100 }));
  });
  it.each(['deny', 'cancel'] as const)('ui consent %s refuses with a reason and records no edit', async answer => {
    const w = await boot(), old = w.root(), before = w.doc.opCount;
    const result = w.command(213, 'ui');
    await vi.waitFor(() => expect(pendingCodeConsent()).toMatchObject({ kind: 'script' }));
    if (answer === 'deny') answerCodeConsent(pendingCodeConsent()!.id, false);
    else { offHost!(); offHost = undefined; }
    expect(await bounded(result)).toMatchObject({ ok: false, kind: 'consent-required',
      reason: 'Parametric generator consent was denied or cancelled.', requestId: expect.any(String),
      keys: [FAMILY_KEY] });
    expect(w.root()).toBe(old); expect(w.doc.opCount).toBe(before);
    expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 100 });
    expect(w.cache.getParametricStats().generatorRuns).toBe(0); expect(pendingCodeConsent()).toBeNull();
  });
  it.each(['abort', 'clear-model', 'store-cancel', 'deadline'] as const)('ui keeps command cancellation during consent: %s', async action => {
    const w = await boot(), old = w.root(), before = w.doc.opCount, abort = new AbortController();
    if (action === 'deadline') vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = w.command(214, 'ui', abort.signal);
    await vi.waitFor(() => expect(pendingCodeConsent()).not.toBeNull());
    if (action === 'abort') abort.abort();
    else if (action === 'clear-model') w.h.plugin.onModelCleared(w.viewer);
    else if (action === 'store-cancel') parametricStoreFor(w.viewer, w.family()).cancel();
    else await vi.advanceTimersByTimeAsync(COMMAND_DEADLINE_MS);
    expect(await result).toMatchObject({ ok: false, kind: action === 'deadline' ? 'timeout' : 'aborted' });
    vi.useRealTimers();
    await vi.waitFor(() => expect(pendingCodeConsent()).toBeNull());
    expect(w.root()).toBe(old); expect(w.doc.opCount).toBe(before);
    expect(w.cache.getParametricStats().generatorRuns).toBe(0);
  });
  it.each([['paused', 1], ['running', 0]] as const)('%s at time %s defers without requesting consent', async (state, time) => {
    const w = await boot(); w.clock.state = state; w.time.simTime = time;
    expect(await bounded(w.command(223))).toMatchObject({ ok: true, value: { status: 'deferred' } });
    expect(pendingCodeConsent()).toBeNull(); expect(w.cache.getParametricStats().generatorRuns).toBe(0);
  });
  it('unchanged values need no consent; one successful edit is one undo step', async () => {
    const w = await boot();
    // An unstamped instance may first heal from the base bake, without generating.
    expect(await bounded(w.command(100))).toMatchObject({ ok: true, value: { generatorRuns: 0 } });
    expect(await bounded(w.command(100))).toMatchObject({ ok: true, value: { status: 'unchanged' } });
    const before = w.doc.opCount;
    setCodeConsent(FAMILY_KEY, true);
    expect(await bounded(w.command(334))).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect(w.doc.opCount).toBe(before + 1);
    await w.doc.undo(); await flush();
    await vi.waitFor(() => expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 100 }));
  });
  it('setFieldAsync and the document queue complete while an interactive rebuild awaits consent; flush does not stack', async () => {
    const w = await boot(); w.clock.state = 'running';
    await w.command(445); w.clock.state = 'paused';
    const swap = vi.spyOn(w.h.plugin, 'rematerializePlacement');
    let settled = false;
    const pending = flushDeferredPlacements().then(result => { settled = true; return result; });
    await vi.waitFor(() => expect(pendingCodeConsent()).not.toBeNull());
    const dialogId = pendingCodeConsent()!.id;
    const path = w.viewer.registry!.getPathForNode(w.family())!;
    await bounded(getActiveEditTarget().setFieldAsync!(path, 'ParametricComponent', 'Label', 'queue-free', undefined));
    await bounded(w.doc.runExclusive(async () => {}));
    expect(await bounded(flushDeferredPlacements())).toEqual([]);
    expect(await bounded(flushDeferredPlacements())).toEqual([]);
    expect(swap).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false); expect(pendingCodeConsent()!.id).toBe(dialogId);
    // Denial takes the legacy base-fallback/rebuild path, which can ask again.
    // Approve only after proving that neither the document queue nor flush waits.
    answerCodeConsent(dialogId, true);
    expect(await bounded(pending)).toEqual(['applied']);
    expect(pendingCodeConsent()).toBeNull();
  });
  it.each(['deadline', 'abort'] as const)('%s releases an in-flight decode, permits the next command and prevents late publication', async mode => {
    const w = await boot(), old = w.root(), before = w.doc.opCount, hold = w.stall();
    const abort = new AbortController();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = w.command(556, 'mcp', abort.signal);
    await vi.waitFor(() => expect(hold.entered()).toBe(true));
    if (mode === 'deadline') {
      expect(COMMAND_DEADLINE_MS).toBeLessThan(120_000);
      await vi.advanceTimersByTimeAsync(COMMAND_DEADLINE_MS);
    } else abort.abort();
    expect(await result).toMatchObject({ ok: false, kind: mode === 'deadline' ? 'timeout' : 'aborted' });
    vi.useRealTimers();
    expect(w.root()).toBe(old); expect(w.doc.opCount).toBe(before);
    setCodeConsent(FAMILY_KEY, true);
    expect(await bounded(w.command(667))).toMatchObject({ ok: true, value: { status: 'applied' } });
    const fresh = w.root(); hold.release(); await flush(100);
    expect(w.root()).toBe(fresh);
    expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 667 });
  });
  it('counts time in the edit queue and never starts an expired queued request', async () => {
    const w = await boot(), store = parametricStoreFor(w.viewer, w.family());
    let release!: () => void;
    const prior = store.request({}, () => true, async () => {
      await new Promise<void>(resolve => { release = resolve; }); return { status: 'unchanged' };
    }, () => ({ status: 'superseded' }));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = w.command(778);
    // The lazy command must enter the store before its deadline can be advanced.
    await vi.waitFor(() => expect(store.getSnapshot().draft).toEqual({ L: 778 }));
    await vi.advanceTimersByTimeAsync(COMMAND_DEADLINE_MS);
    expect(await result).toMatchObject({ ok: false, kind: 'timeout' });
    release(); await prior; vi.useRealTimers();
    expect(pendingCodeConsent()).toBeNull();
    setCodeConsent(FAMILY_KEY, true);
    expect(await bounded(w.command(889))).toMatchObject({ ok: true, value: { status: 'applied' } });
  });
  it.each(['ui', 'mcp'] as const)('%s command queued behind interactive consent expires without cancelling the dialog or starting later', async origin => {
    const w = await boot(), store = parametricStoreFor(w.viewer, w.family());
    const preview = vi.spyOn(w.h.plugin, 'resolveParametricPreview');
    let settled = false;
    const interactive = setPlacementParams(w.viewer, w.h.plugin, w.id, { L: 890 })
      .then(result => { settled = true; return result; });
    await vi.waitFor(() => expect(pendingCodeConsent()).not.toBeNull());
    const dialogId = pendingCodeConsent()!.id, before = w.doc.opCount;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const command = w.command(891, origin);
    // The real interactive request owns the store tail, not just a synthetic blocker.
    await vi.waitFor(() => expect(store.getSnapshot().draft).toEqual({ L: 891 }));
    await vi.advanceTimersByTimeAsync(COMMAND_DEADLINE_MS);
    vi.useRealTimers();
    expect(await bounded(command)).toMatchObject({ ok: false, kind: 'timeout' });
    expect(settled).toBe(false); expect(pendingCodeConsent()!.id).toBe(dialogId);
    expect(preview).not.toHaveBeenCalled(); expect(w.doc.opCount).toBe(before);
    answerCodeConsent(dialogId, true);
    await bounded(interactive);
    // Once the predecessor settles, the expired callback must still never run.
    await bounded(w.doc.runExclusive(async () => {}));
    expect(preview).not.toHaveBeenCalled(); expect(w.doc.opCount).toBe(before);
    expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 890 });
    expect(pendingCodeConsent()).toBeNull();
  });
  it('an interactive edit ignores command cancellation and deadlines and records before its dialog is answered', async () => {
    const w = await boot(), before = w.doc.opCount, abort = new AbortController();
    const preflight = vi.spyOn(w.h.plugin, 'resolveParametricPreview');
    const result = setPlacementParams(w.viewer, w.h.plugin, w.id, { L: 901 }, null, { signal: abort.signal });
    await vi.waitFor(() => expect(pendingCodeConsent()).not.toBeNull());
    expect(w.doc.opCount).toBe(before + 1);
    const dialogId = pendingCodeConsent()!.id;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    abort.abort(); await vi.advanceTimersByTimeAsync(COMMAND_DEADLINE_MS);
    expect(pendingCodeConsent()!.id).toBe(dialogId);
    expect(preflight).not.toHaveBeenCalled();
    answerCodeConsent(dialogId, true); vi.useRealTimers();
    expect(await bounded(result)).toMatchObject({ status: 'applied', values: { L: 901 } });
  });
  it('a field waiting in the document queue cannot write after cancellation', async () => {
    const w = await boot(), abort = new AbortController();
    let release!: () => void;
    const blocker = w.doc.runExclusive(() => new Promise<void>(resolve => { release = resolve; }));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    const path = w.viewer.registry!.getPathForNode(w.family())!;
    const op = getActiveEditTarget().setFieldAsync!(path, 'ParametricComponent', 'Values', { L: 903 }, { L: 100 }, { signal: abort.signal });
    const failed = expect(op).rejects.toBeDefined();
    abort.abort(); release(); await blocker; await failed;
    expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 100 });
    await bounded(getActiveEditTarget().setFieldAsync!(path, 'ParametricComponent', 'Label', 'after-abort', undefined));
  });
  it('cancelled consent is false and cannot consume another caller\'s later Always for the same foreign origin', async () => {
    await boot();
    const origin = { originClass: 'foreign-or-unknown' as const, sourceUrl: 'https://foreign.example/family.glb',
      sourceOrigin: 'https://foreign.example' }, scope = {}, abort = new AbortController();
    const cancelled = requestParametricGeneratorConsent(origin, scope, { signal: abort.signal });
    await vi.waitFor(() => expect(pendingCodeConsent()).not.toBeNull());
    const cancelledId = pendingCodeConsent()!.id;
    const other = requestParametricGeneratorConsent(origin, scope);
    await vi.waitFor(() => expect(pendingCodeConsent()).toMatchObject({ id: cancelledId, count: 2 }));
    abort.abort();
    expect(await cancelled).toBe(false);
    expect(pendingCodeConsent()!.id).toBe(cancelledId); // The other waiter still owns this dialog.
    answerCodeConsent(cancelledId, true, true);
    expect(pendingCodeConsent()).toBeNull();
    expect(await other).toBe(true); expect(await cancelled).toBe(false);
  });
  it.each(['deactivate', 'clear-model'] as const)('%s cancels only command work', async action => {
    const w = await boot(), old = w.root(), hold = w.stall();
    const result = w.command(904);
    await vi.waitFor(() => expect(hold.entered()).toBe(true));
    if (action === 'deactivate') w.h.plugin.setActive(false);
    else w.h.plugin.onModelCleared(w.viewer);
    expect(await bounded(result)).toMatchObject({ ok: false, kind: 'aborted' });
    hold.release(); await flush(30);
    if (action === 'deactivate') expect(w.root()).toBe(old);
    expect(w.cache.getParametricStats().generatorRuns).toBe(0);
  });
  it('deactivating the planner leaves an interactive consent waiter alive', async () => {
    const w = await boot();
    let settled = false;
    const result = setPlacementParams(w.viewer, w.h.plugin, w.id, { L: 905 })
      .then(result => { settled = true; return result; });
    await vi.waitFor(() => expect(pendingCodeConsent()).not.toBeNull());
    const dialogId = pendingCodeConsent()!.id;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    w.h.plugin.setActive(false);
    await vi.advanceTimersByTimeAsync(COMMAND_DEADLINE_MS);
    expect(settled).toBe(false); expect(pendingCodeConsent()!.id).toBe(dialogId);
    vi.useRealTimers();
    // Finish the original waiter without entering the denial fallback's next dialog.
    answerCodeConsent(dialogId, true);
    expect(await bounded(result)).toMatchObject({ status: 'applied', values: { L: 905 } });
    expect(pendingCodeConsent()).toBeNull();
  });
  it.each([false, true])('two UI rebuilds of one origin share one dialog (Always=%s)', async always => {
    const w = await boot();
    const secondId = await w.h.plugin.placeComponent(w.entry, [10, 0, 0]);
    const secondFamily = () => familiesOfPlacement(w.h.plugin.getPlacedRootById(secondId)!)[0].node;
    const preview = vi.spyOn(w.h.plugin, 'resolveParametricPreview');
    const first = setPlacementParams(w.viewer, w.h.plugin, w.id, { L: 910 });
    await vi.waitFor(() => expect(pendingCodeConsent()).not.toBeNull());
    const dialogId = pendingCodeConsent()!.id;
    const second = setPlacementParams(w.viewer, w.h.plugin, secondId, { L: 911 });
    await vi.waitFor(() => expect(pendingCodeConsent()).toMatchObject({ id: dialogId, count: 2 }));
    answerCodeConsent(dialogId, true, always);
    expect(await bounded(Promise.all([first, second]))).toEqual([
      expect.objectContaining({ status: 'applied' }), expect.objectContaining({ status: 'applied' }),
    ]);
    expect(pendingCodeConsent()).toBeNull(); expect(preview).not.toHaveBeenCalled();
    expect(secondFamily().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 911 });
  });
  it('each signalled consent waiter detaches independently; the last waiter removes the dialog', async () => {
    await boot();
    const origin = { originClass: 'foreign-or-unknown' as const, sourceUrl: null }, scope = {};
    const a = new AbortController(), b = new AbortController();
    const first = requestParametricGeneratorConsent(origin, scope, { signal: a.signal });
    await vi.waitFor(() => expect(pendingCodeConsent()).not.toBeNull());
    const id = pendingCodeConsent()!.id;
    const second = requestParametricGeneratorConsent(origin, scope, { signal: b.signal });
    await vi.waitFor(() => expect(pendingCodeConsent()).toMatchObject({ id, count: 2 }));
    a.abort(); expect(await first).toBe(false); expect(pendingCodeConsent()!.id).toBe(id);
    b.abort(); expect(await second).toBe(false); expect(pendingCodeConsent()).toBeNull();
  });
  it.each([true, false])('cancelling a signalled waiter preserves the ordinary dialog promise (signalled first: %s)', async signalledFirst => {
    offHost = registerCodeConsentHost('script');
    const abort = new AbortController(), scope = {}, origin = 'https://consent.test';
    const signalled = () => requestScriptCodeConsent(origin, 1, scope, false, undefined, abort.signal);
    const ordinary = () => requestScriptCodeConsent(origin, 1, scope);
    const first = signalledFirst ? signalled() : ordinary();
    const second = signalledFirst ? ordinary() : signalled();
    const id = pendingCodeConsent()!.id;
    abort.abort();
    expect(await bounded(signalledFirst ? first : second)).toBe(false);
    expect(pendingCodeConsent()).toMatchObject({ id, count: 2 });
    answerCodeConsent(id, true, true);
    expect(await bounded(signalledFirst ? second : first)).toBe(true);
    expect(await ordinary()).toBe(true);
    expect(pendingCodeConsent()).toBeNull();
  });
  it('values-editor UI edits, undo/redo and applyOp without options keep the existing asynchronous rebuild', async () => {
    const w = await boot(), before = w.doc.opCount;
    // Install the production listener without changing the current values.
    await setPlacementParams(w.viewer, w.h.plugin, w.id, { L: 100 });
    const path = w.viewer.registry!.getPathForNode(w.family())!;
    const preview = vi.spyOn(w.h.plugin, 'resolveParametricPreview');
    const field = (L: number, prev: number) => getActiveEditTarget().setFieldAsync!(
      path, 'ParametricComponent', 'Values', { L }, { L: prev });
    const edit = field(920, 100);
    await bounded(edit); // Recording does not wait for the dialog.
    await vi.waitFor(() => expect(pendingCodeConsent()).not.toBeNull());
    expect(w.doc.opCount).toBe(before + 1);
    answerCodeConsent(pendingCodeConsent()!.id, true);
    await vi.waitFor(() => expect(parametricStoreFor(w.viewer, w.family()).getSnapshot().busy).toBe(false));
    await w.doc.undo(); await flush(50);
    await vi.waitFor(() => expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 100 }));
    await w.doc.redo(); await flush(50);
    await vi.waitFor(() => expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 920 }));
    // No lifetime options: the ordinary RvDocument entry must still record at once.
    await bounded(w.doc.applyOp({ id: crypto.randomUUID(), ts: Date.now(), schemaV: 1,
      kind: 'setField', nodePath: path, componentType: 'ParametricComponent', fieldName: 'Values',
      value: { L: 921 }, prev: { L: 920 } }));
    await vi.waitFor(() => expect(pendingCodeConsent()).not.toBeNull());
    expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 921 });
    answerCodeConsent(pendingCodeConsent()!.id, true);
    await vi.waitFor(() => expect(parametricStoreFor(w.viewer, w.family()).getSnapshot().busy).toBe(false));
    expect(preview).not.toHaveBeenCalled();
  });
  it.each(['deadline', 'abort'] as const)('%s after recording returns deferred/rebuild-pending and rebuilds later', async mode => {
    const w = await boot(), before = w.doc.opCount, abort = new AbortController();
    setCodeConsent(FAMILY_KEY, true);
    const swap = w.h.plugin.rematerializePlacement.bind(w.h.plugin);
    let release!: () => void, entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(w.h.plugin, 'rematerializePlacement').mockImplementationOnce(async (...args) => {
      entered = true; await gate; return swap(...args);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = w.command(930, 'mcp', abort.signal);
    await vi.waitFor(() => { expect(entered).toBe(true); expect(w.doc.opCount).toBe(before + 1); });
    if (mode === 'deadline') await vi.advanceTimersByTimeAsync(COMMAND_DEADLINE_MS);
    else abort.abort();
    expect(await result).toMatchObject({ ok: true, value: { status: 'deferred', reason: 'rebuild-pending' } });
    expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 930 });
    expect(parametricStoreFor(w.viewer, w.family()).getSnapshot()).toMatchObject({ pending: true, error: null });
    vi.useRealTimers(); release(); await flush(50);
    expect(await bounded(flushDeferredPlacements())).toEqual(['applied']);
    expect(parametricStoreFor(w.viewer, w.family()).getSnapshot()).toMatchObject({ busy: false, pending: false });
    expect(w.doc.opCount).toBe(before + 1);
    await w.doc.undo(); await flush(50);
    await vi.waitFor(() => expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 100 }));
  });
  it('store cancellation after recording returns rebuild-pending with an aborted refusal', async () => {
    const w = await boot(), before = w.doc.opCount;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    setCodeConsent(FAMILY_KEY, true);
    const swap = w.h.plugin.rematerializePlacement.bind(w.h.plugin);
    let release!: () => void, signal: AbortSignal | undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(w.h.plugin, 'rematerializePlacement').mockImplementationOnce(async (...args) => {
      signal = args[3]?.signal; await gate; return swap(...args);
    });
    const result = w.command(932);
    try {
      await vi.waitFor(() => { expect(signal).toBeDefined(); expect(w.doc.opCount).toBe(before + 1); });
      const store = parametricStoreFor(w.viewer, w.family());
      store.cancel();
      expect(signal!.reason).toMatchObject({ code: 'consent-required', kind: 'aborted',
        requestId: expect.any(String), keys: [], openId: null });
      expect(await bounded(result)).toMatchObject({ ok: true, value: { status: 'deferred', reason: 'rebuild-pending' } });
      expect(store.getSnapshot()).toMatchObject({ busy: false, pending: true, error: null });
    } finally { release(); }
    await flush(50);
    expect(await bounded(flushDeferredPlacements())).toEqual(['applied']);
    expect(w.doc.opCount).toBe(before + 1);
  });
  it('interactive rebuilds inherit only command cancellation and a refused placement cannot stop the flush', async () => {
    const w = await boot();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const secondId = await w.h.plugin.placeComponent(w.entry, [10, 0, 0]);
    await w.doc.runExclusive(async () => {});
    w.clock.state = 'running';
    await w.command(933);
    await setPlacementParams(w.viewer, w.h.plugin, secondId, { L: 934 });
    setCodeConsent(FAMILY_KEY, true);
    w.clock.state = 'paused';
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const swap = vi.spyOn(w.h.plugin, 'rematerializePlacement')
      .mockImplementationOnce(async () => { await gate; return false; })
      .mockRejectedValueOnce(new Error('Interactive rebuild failed'));
    const command = w.command(935);
    try {
      await vi.waitFor(() => expect(swap).toHaveBeenCalledTimes(1));
      const interactive = rematerialize({ planner: w.h.plugin, viewer: w.viewer }, w.id);
      release();
      expect(await bounded(interactive)).toBe('failed');
      expect(swap.mock.calls[0][3]?.requestedByCommand).toBe(true);
      expect(swap.mock.calls[1][3]).toEqual({ signal: swap.mock.calls[0][3]?.signal });
      expect(await bounded(command)).toMatchObject({ ok: true, value: { status: 'superseded' } });
      // Refusals still reject rematerialize; the flush must isolate that rejection too.
      swap.mockRejectedValueOnce(Object.assign(new Error('Placement request aborted'),
        { kind: 'aborted', requestId: 'flush-aborted', keys: [], openId: null }));
      expect(await bounded(flushDeferredPlacements())).toEqual(['failed', 'applied']);
      expect(familiesOfPlacement(w.h.plugin.getPlacedRootById(secondId)!)[0].node
        .userData.realvirtual.ParametricComponent.Values).toEqual({ L: 934 });
      expect(await flushDeferredPlacements()).toEqual([]);
    } finally { release(); }
  });
  it.each(['Placement rebuild failed', 'The editing document changed'])('reports "%s" after recording as an error, not deferred success', async message => {
    const w = await boot(), before = w.doc.opCount;
    setCodeConsent(FAMILY_KEY, true);
    const target = getActiveEditTarget(), write = target.setFieldAsync!.bind(target);
    // An async target may record the op, then fail while finishing its rebuild.
    vi.spyOn(target, 'setFieldAsync').mockImplementationOnce(async (...args) => {
      await write(...args);
      expect(w.doc.opCount).toBe(before + 1);
      throw new Error(message);
    });
    expect(await bounded(w.command(935))).toMatchObject({ ok: false, kind: 'threw', reason: message });
    expect(w.doc.opCount).toBe(before + 1);
    expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 935 });
    expect(await flushDeferredPlacements()).toEqual([]);
  });
  it.each(['Placement rebuild failed', 'The editing document changed'])('reports a swap error "%s" after recording as an error', async message => {
    const w = await boot(), before = w.doc.opCount;
    setCodeConsent(FAMILY_KEY, true);
    vi.spyOn(w.h.plugin, 'rematerializePlacement').mockRejectedValueOnce(new Error(message));
    expect(await bounded(w.command(936))).toMatchObject({ ok: false, kind: 'threw', reason: message });
    expect(w.doc.opCount).toBe(before + 1);
    expect(w.family().userData.realvirtual.ParametricComponent.Values).toEqual({ L: 936 });
    expect(await flushDeferredPlacements()).toEqual([]);
  });
  it('a slow bake before the Values op returns timeout, preserves the protocol and cannot publish late', async () => {
    const w = await boot(), old = w.root(), before = w.doc.opCount;
    setCodeConsent(FAMILY_KEY, true);
    const cache = w.cache as unknown as { _bakeTree: (key: string, bakedKey: string, tree: Group,
      epoch: number, current: () => boolean) => Promise<BakedAsset> };
    const bake = cache._bakeTree.bind(cache);
    let release!: () => void, entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(cache, '_bakeTree').mockImplementationOnce(async (...args) => {
      entered = true; await gate; return bake(...args);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const result = w.command(940);
    await vi.waitFor(() => expect(entered).toBe(true));
    await vi.advanceTimersByTimeAsync(COMMAND_DEADLINE_MS);
    const response = await result;
    expect(response).toMatchObject({ ok: false, kind: 'timeout', reason: expect.stringContaining('timed out'),
      requestId: expect.any(String), keys: expect.any(Array) });
    expect(JSON.parse(commandResultJson(response))).toMatchObject({ ok: false, kind: 'timeout' });
    expect(w.doc.opCount).toBe(before); expect(w.root()).toBe(old); expect(pendingCodeConsent()).toBeNull();
    vi.useRealTimers(); release(); await flush(100);
    expect(w.root()).toBe(old);
  });
  it('cancel without an external signal preserves the running result and supersedes queued work', async () => {
    const store = new ParametricEditStore({ L: 100 });
    let release!: () => void;
    const result = store.request({}, () => true, async (_values, _current, signal) => {
      expect(signal).toBeUndefined();
      await new Promise<void>(resolve => { release = resolve; }); return { status: 'unchanged' };
    }, () => ({ status: 'superseded' }));
    await flush();
    const run = vi.fn(async () => ({ status: 'applied' }));
    const queued = store.request({}, () => true, run, () => ({ status: 'superseded' }));
    store.cancel(); release();
    expect(await result).toEqual({ status: 'unchanged' });
    expect(await queued).toEqual({ status: 'superseded' }); expect(run).not.toHaveBeenCalled();
  });
  it('invalidating a completed request never aborts its own command controller', async () => {
    const store = new ParametricEditStore({}), external = new AbortController();
    let valid = true;
    const captured: { signal?: AbortSignal } = {};
    const result = store.request({}, () => valid, async (_values, _current, signal) => {
      captured.signal = signal; valid = false; return { status: 'superseded' };
    }, () => ({ status: 'superseded' }), external.signal);
    expect(await result).toEqual({ status: 'superseded' });
    expect(captured.signal?.aborted).toBe(false);
  });
  it('asset-editor deferred flush continues after cancel without a signal', async () => {
    const w = await boot(), root = asset(), registry = new NodeRegistry();
    const second = asset().children[0]; second.name = 'Family2'; setNodeId(second, 'p5-family2'); root.add(second);
    carryByteOrigin(root, { originClass: 'local-input', sourceUrl: null });
    for (const family of root.children) {
      family.userData.realvirtual.ParametricComponent.BakedInputHash = (await resolveFamilyInputs(family)).inputHash;
    }
    root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
    const clock = { state: 'running', desControl: null };
    const viewer = { ...w.viewer, registry, currentModelRoot: root, runtime: clock, simTime: 0,
      getPlugin: () => undefined } as unknown as RVViewer;
    const doc = scratchAssetDocument(viewer);
    const paths = root.children.map(node => registry.getPathForNode(node)!);
    const firstStore = parametricStoreFor(viewer, root.children[0], doc);
    const resolveInputs: typeof resolveFamilyInputs = async (...args) => {
      const inputs = await resolveFamilyInputs(...args);
      if (args[0] === root.children[0]) firstStore.cancel();
      return inputs;
    };
    try {
      for (const path of paths) expect(await regenerateParametric({ viewer, doc, resolveInputs }, path, { L: 100 }))
        .toMatchObject({ status: 'deferred' });
      clock.state = 'paused';
      expect(await bounded(flushDeferredRegenerations())).toEqual([
        expect.objectContaining({ status: 'unchanged' }), expect.objectContaining({ status: 'unchanged' }),
      ]);
      expect(pendingCodeConsent()).toBeNull();
    } finally { clearDeferredRegenerations(); doc.dispose(); }
  });
  it.each(['cancel', 'document-change', 'finished-invalid'] as const)('asset-editor regenerate without a signal: %s returns its result/superseded', async action => {
    const w = await boot(), root = asset(), registry = new NodeRegistry();
    root.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
    carryByteOrigin(root, { originClass: 'local-input', sourceUrl: null });
    const viewer = { ...w.viewer, registry, currentModelRoot: root, documentOpenId: 1,
      getPlugin: () => undefined } as unknown as RVViewer;
    const doc = scratchAssetDocument(viewer), family = root.children[0];
    const path = registry.getPathForNode(family)!;
    let release!: () => void, entered = false;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const resolveInputs: typeof resolveFamilyInputs = async (...args) => {
      entered = true; await gate; return resolveFamilyInputs(...args);
    };
    try {
      const result = regenerateParametric({ viewer, doc, resolveInputs }, path,
        { L: action === 'finished-invalid' ? 100 : 950 });
      await vi.waitFor(() => expect(entered).toBe(true));
      if (action === 'cancel') parametricStoreFor(viewer, family, doc).cancel();
      else Object.assign(viewer, { documentOpenId: 2 });
      release();
      expect(await bounded(result)).toMatchObject({ status: action === 'finished-invalid' ? 'unchanged' : 'superseded' });
      expect(doc.getSnapshot().opCount).toBe(0); expect(pendingCodeConsent()).toBeNull();
    } finally { doc.dispose(); }
  });
});
