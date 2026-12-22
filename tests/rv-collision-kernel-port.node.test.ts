// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2517 P1: real TS fixtures, independent scratch, fake provider ownership. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Matrix4, Mesh } from 'three';
import * as narrow from '../src/core/engine/rv-collision-narrowphase';
import {
  beginKernelQuery, collisionKernelRegistry, collisionKernelStatus, createKernelScope,
  endKernelQuery, runKernelIdleEpoch, overlapParts, releaseParts, releaseScope, requestCollisionKernel,
  type CollisionKernelProvider, type CollisionKernelScope, type GapGeometrySource,
  measureGapViaKernel, gapKernelScope, type GapKernelResult, type GapKernelTarget,
} from '../src/core/engine/rv-collision-kernel-port';
import { buildPickStructure, buildSegmentOnlyStructure } from '../src/core/engine/rv-pick-build';
import { TOUCH_EPS } from '../src/core/engine/rv-collision-tri-tri';
import { makeRandom } from './helpers/seeded-random';
import { runRenderIdleHook } from '../src/core/rv-render-idle-hooks';

/** Same public primitive/bake-builder pattern as rv-collision-run-cache-fixture. */
function part(mode: 'tree' | 'segment' | 'flat' = 'tree'): narrow.NarrowPart {
  const geometry = new BoxGeometry(1, 0.8, 0.6, 3, 3, 3);
  const position = geometry.getAttribute('position').array as Float32Array;
  const index = Uint32Array.from(geometry.index!.array);
  const segments = [{ indexStart: 0, indexCount: index.length, node: 0, owner: 0 }];
  const pick = mode === 'flat' ? null : mode === 'tree'
    ? buildPickStructure(position, index, segments, { clusterTris: 8, leafClusters: 2 }).data
    : buildSegmentOnlyStructure(position, index, segments);
  geometry.dispose();
  return { position, positionReader: null, index, pick, segmentOnly: mode === 'segment',
    intervals: new Uint32Array([0, pick ? 0 : index.length / 3 - 1]), intervalCount: 1,
    localBox: new Float64Array([-0.5, -0.4, -0.3, 0.5, 0.4, 0.3]),
    world: Float64Array.from(new Matrix4().elements) };
}

function fakeProvider(result = 0) {
  const handles = new WeakMap<narrow.NarrowPart, number>();
  let next = 0;
  return {
    abiVersion: 2,
    acquirePart: vi.fn((_scope, p: narrow.NarrowPart) => {
      let handle = handles.get(p);
      if (handle === undefined) { handle = ++next; handles.set(p, handle); }
      return handle;
    }),
    releaseHandle: vi.fn((_handle: number) => {}),
    overlap: vi.fn(() => result),
    overlapBatch: vi.fn(() => -1),
    clearCache: vi.fn((_scope?: CollisionKernelScope) => {}),
    stats: vi.fn(() => ({ parts: next, bytes: next * 100, buildMs: 4, cachedParts: 0, cachedBytes: 0, evictions: 0 })),
  } satisfies CollisionKernelProvider;
}

function scratch() { return { counters: narrow.createNarrowCounters(), witness: narrow.createNarrowWitness() }; }
function overlap(scope: ReturnType<typeof createKernelScope>, a: narrow.NarrowPart, b: narrow.NarrowPart) {
  const s = scratch();
  return overlapParts(scope, a, b, 0, TOUCH_EPS, s.counters, s.witness);
}
function viewer(declared = true) {
  return { features: { isDeclared: vi.fn(() => declared), isActive: vi.fn(() => false),
    ensure: vi.fn(async () => {}) } };
}

beforeEach(() => {
  collisionKernelRegistry.reset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  collisionKernelRegistry.reset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('collision tick activity', () => {
  function provider() {
    return { ...fakeProvider(), beginTick: vi.fn(() => {}),
      endTick: vi.fn((_hasQuery?: boolean, _simulationPaused?: boolean, _idleEpoch?: boolean) => {}) };
  }
  it('installs the module-lifetime render hook without activating an absent provider', () => {
    const host = { ...viewer(), isSimulationPaused: true };
    const storage = { getItem: vi.fn(() => null) };
    vi.stubGlobal('localStorage', storage);
    runRenderIdleHook(host, 0);
    expect(storage.getItem).not.toHaveBeenCalled();
    expect(host.features.ensure).not.toHaveBeenCalled();
    const p = provider(); collisionKernelRegistry.register(p);
    runRenderIdleHook(host, 0); runRenderIdleHook(host, 0);
    expect(p.beginTick).toHaveBeenCalledTimes(1);
    expect(p.endTick).toHaveBeenCalledExactlyOnceWith(false, true, true);
    collisionKernelRegistry.reset();
    storage.getItem.mockClear(); runRenderIdleHook(host, 16);
    expect(p.beginTick).toHaveBeenCalledTimes(1);
    expect(storage.getItem).not.toHaveBeenCalled();
    const next = provider(); collisionKernelRegistry.register(next);
    runRenderIdleHook(host, 16);
    expect(next.endTick).toHaveBeenCalledExactlyOnceWith(false, true, true);
    expect(next.acquirePart).not.toHaveBeenCalled();
    expect(host.features.ensure).not.toHaveBeenCalled();
  });
  it('counts every query epoch, cached acquisitions, and nested queries', () => {
    const p = provider(), owner = createKernelScope('tick activity'), a = part(), b = part();
    collisionKernelRegistry.register(p);
    beginKernelQuery(); endKernelQuery();
    expect(p.endTick).toHaveBeenLastCalledWith(true, false, false);
    beginKernelQuery(); overlap(owner, a, b); endKernelQuery();
    expect(p.endTick).toHaveBeenLastCalledWith(true, false, false);
    p.acquirePart.mockClear(); p.endTick.mockClear();
    // Even declined cached handles bypass acquirePart: this is still a query.
    p.acquirePart.mockReturnValue(0);
    releaseScope(owner);
    const declined = createKernelScope('cached decline');
    beginKernelQuery(); overlap(declined, a, b); endKernelQuery();
    p.acquirePart.mockClear(); p.endTick.mockClear();
    beginKernelQuery(); beginKernelQuery(); overlap(declined, a, b); endKernelQuery();
    expect(p.endTick).not.toHaveBeenCalled();
    endKernelQuery();
    expect(p.acquirePart).not.toHaveBeenCalled();
    expect(p.endTick).toHaveBeenCalledExactlyOnceWith(true, false, false);
    releaseScope(declined);
  });
  it('reads the outer viewer pause signal at epoch end without a feature request', () => {
    const p = provider(), host = { ...viewer(), isSimulationPaused: false };
    collisionKernelRegistry.register(p);
    beginKernelQuery(host); host.isSimulationPaused = true; endKernelQuery();
    expect(p.endTick).toHaveBeenLastCalledWith(true, true, false);
    beginKernelQuery(host); host.isSimulationPaused = false; endKernelQuery();
    expect(p.endTick).toHaveBeenLastCalledWith(true, false, false);
    expect(host.features.ensure).not.toHaveBeenCalled();
  });
  it('runs explicit idle epochs only for a paused host with a provider, without activation', () => {
    const host = { ...viewer(), isSimulationPaused: true };
    runKernelIdleEpoch(host);
    expect(host.features.ensure).not.toHaveBeenCalled();
    const p = provider(); collisionKernelRegistry.register(p);
    host.isSimulationPaused = false; runKernelIdleEpoch(host);
    expect(p.beginTick).not.toHaveBeenCalled();
    host.isSimulationPaused = true; runKernelIdleEpoch(host);
    expect(p.beginTick).toHaveBeenCalledTimes(1);
    expect(p.endTick).toHaveBeenCalledExactlyOnceWith(false, true, true);
    beginKernelQuery(host); runKernelIdleEpoch(host); endKernelQuery();
    expect(p.beginTick).toHaveBeenCalledTimes(2);
    expect(p.endTick).toHaveBeenLastCalledWith(true, true, false);
    expect(p.acquirePart).not.toHaveBeenCalled(); expect(host.features.ensure).not.toHaveBeenCalled();
  });
  it('skips idle ticks without pending work and resumes when demand appears', () => {
    const host = { ...viewer(), isSimulationPaused: true };
    const p = { ...provider(), hasPendingWork: vi.fn(() => false) };
    collisionKernelRegistry.register(p);
    runKernelIdleEpoch(host, 100);
    expect(p.beginTick).not.toHaveBeenCalled(); expect(p.endTick).not.toHaveBeenCalled();
    expect(p.stats).not.toHaveBeenCalled(); expect(host.features.ensure).not.toHaveBeenCalled();
    p.hasPendingWork.mockReturnValue(true);
    runKernelIdleEpoch(host, 100); // The empty attempt did not consume this frame.
    expect(p.beginTick).toHaveBeenCalledTimes(1);
    expect(p.endTick).toHaveBeenCalledExactlyOnceWith(false, true, true);
  });
  it('shares one idle epoch across paused viewers in the same animation frame', () => {
    const a = { ...viewer(), isSimulationPaused: true }, b = { ...viewer(), isSimulationPaused: true };
    const p = { ...provider(), hasPendingWork: vi.fn(() => true) };
    collisionKernelRegistry.register(p);
    runKernelIdleEpoch(a, 0); runKernelIdleEpoch(b, 0);
    expect(p.beginTick).toHaveBeenCalledTimes(1); expect(p.endTick).toHaveBeenCalledTimes(1);
    expect(p.hasPendingWork).toHaveBeenCalledTimes(1);
    runKernelIdleEpoch(b, 16); runKernelIdleEpoch(a, 16);
    expect(p.beginTick).toHaveBeenCalledTimes(2); expect(p.endTick).toHaveBeenCalledTimes(2);
    expect(a.features.ensure).not.toHaveBeenCalled(); expect(b.features.ensure).not.toHaveBeenCalled();
  });
  it('does not let a disabled viewer consume the shared idle frame', () => {
    const disabled = { ...viewer(), isSimulationPaused: true }, enabled = { ...viewer(), isSimulationPaused: true };
    const p = provider(); collisionKernelRegistry.register(p);
    vi.stubGlobal('localStorage', { getItem: () => '0' });
    runKernelIdleEpoch(disabled, 100);
    vi.unstubAllGlobals(); runKernelIdleEpoch(enabled, 100);
    expect(p.beginTick).toHaveBeenCalledTimes(1);
  });
  it('contains pending-work check failures without opening a tick', () => {
    const p = { ...provider(), hasPendingWork: vi.fn(() => { throw new Error('pending check'); }) };
    collisionKernelRegistry.register(p);
    expect(() => runKernelIdleEpoch({ ...viewer(), isSimulationPaused: true }, 100)).not.toThrow();
    expect(p.beginTick).not.toHaveBeenCalled(); expect(p.endTick).not.toHaveBeenCalled();
    expect(collisionKernelRegistry.state).toBe('failed');
  });
  it('counts a query nested in an idle epoch as active', () => {
    const host = { ...viewer(), isSimulationPaused: true }, p = provider();
    collisionKernelRegistry.register(p);
    p.beginTick.mockImplementation(() => { beginKernelQuery(host); endKernelQuery(); });
    runKernelIdleEpoch(host);
    expect(p.endTick).toHaveBeenCalledExactlyOnceWith(true, true, true);
  });
  it('keeps disabled hosts and providers without tick methods inert on idle frames', () => {
    const host = { ...viewer(), isSimulationPaused: true }, p = provider();
    vi.stubGlobal('localStorage', { getItem: () => '0' });
    collisionKernelRegistry.register(p); runKernelIdleEpoch(host);
    expect(p.beginTick).not.toHaveBeenCalled(); expect(p.endTick).not.toHaveBeenCalled();
    expect(host.features.ensure).not.toHaveBeenCalled();
    collisionKernelRegistry.reset(); vi.unstubAllGlobals();
    const oldProvider = fakeProvider(); collisionKernelRegistry.register(oldProvider);
    expect(() => runKernelIdleEpoch(host)).not.toThrow();
    expect(oldProvider.acquirePart).not.toHaveBeenCalled();
  });
  it('counts a gap request that falls back before any provider acquisition', () => {
    const p = { ...provider(), acquireGapPart: vi.fn(() => 0), gap: vi.fn(() => null) };
    collisionKernelRegistry.register(p);
    const target: GapKernelTarget = { triangles: 200001, sources: [] };
    expect(measureGapViaKernel(null, createKernelScope('large gap'), target, target, 0)).toBeNull();
    expect(p.acquireGapPart).not.toHaveBeenCalled();
    expect(p.endTick).toHaveBeenCalledExactlyOnceWith(true, false, false);
  });
});

describe('F6/F11 gap port', () => {
  function fixture() {
    const geometry = new BoxGeometry();
    const target: GapKernelTarget = { triangles: 12,
      sources: [{ mesh: new Mesh(geometry), start: 0, count: 36, world: new Float64Array(new Matrix4().elements) }] };
    const provider = { ...fakeProvider(), acquireGapPart: vi.fn((_scope: CollisionKernelScope, _source: GapGeometrySource) => 7),
      gap: vi.fn<() => GapKernelResult | null>(() => ({ distance: 0.00010049,
        closestA: [0, 0, 0], closestB: [0.00010049, 0, 0], srcA: 0, triA: 0, srcB: 0, triB: 0,
        overlap: false, containedAinB: false, containedBinA: false })) } satisfies CollisionKernelProvider;
    return { geometry, target, provider, scope: createKernelScope('gap-unit') };
  }
  it('requests web_check_gap without roles and keeps a pre-request snapshot', () => {
    const f = fixture(), host = viewer();
    host.features.ensure.mockImplementation(async () => { collisionKernelRegistry.register(f.provider); });
    try {
      expect(measureGapViaKernel(host, f.scope, f.target, f.target, 0.1)).toBeNull();
      expect(host.features.ensure).toHaveBeenCalledWith('collision-kernel', 'command:web_check_gap');
      expect(f.provider.acquireGapPart).not.toHaveBeenCalled();
      expect(measureGapViaKernel(host, f.scope, f.target, f.target, 0.1)).toMatchObject({ gapMm: 0.1, contact: true });
      expect(host.features.ensure).toHaveBeenCalledTimes(1);
    } finally { releaseScope(f.scope); f.geometry.dispose(); }
    expect(f.provider.releaseHandle).toHaveBeenCalledExactlyOnceWith(7);
  });
  it('maps rounded points, both containment orientations, local declines and traps', () => {
    const f = fixture(); collisionKernelRegistry.register(f.provider);
    try {
      expect(measureGapViaKernel(null, f.scope, f.target, f.target, 0.1)).toEqual({ gapMm: 0.1, contact: true,
        overlap: false, contained: false, toleranceMm: 0.1, closestA: [0, 0, 0], closestB: [0.1, 0, 0] });
      const raw = f.provider.gap.mock.results[0].value!;
      for (const containedIn of ['a', 'b'] as const) {
        f.provider.gap.mockReturnValueOnce({ ...raw, overlap: true,
          containedAinB: containedIn === 'a', containedBinA: containedIn === 'b' });
        expect(measureGapViaKernel(null, f.scope, f.target, f.target, 0.1)).toEqual({ gapMm: 0, contact: true,
          overlap: true, contained: true, containedIn, toleranceMm: 0.1 });
      }
      f.provider.gap.mockReturnValueOnce(null);
      expect(measureGapViaKernel(null, f.scope, f.target, f.target, 0.1)).toBeNull();
      expect(collisionKernelRegistry.state).toBe('ready');
      f.provider.gap.mockImplementationOnce(() => { throw new Error('gap trap'); });
      expect(measureGapViaKernel(null, f.scope, f.target, f.target, 0.1)).toBeNull();
      expect(collisionKernelRegistry.state).toBe('failed');
    } finally { releaseScope(f.scope); f.geometry.dispose(); }
    // Each query drops ownership; failure also purges provider cache entries.
    expect(f.provider.releaseHandle.mock.calls).toEqual([[7], [7], [7], [7], [7]]);
    expect(f.provider.clearCache).toHaveBeenCalledExactlyOnceWith();
  });
  it('retains one gap scope per viewer and one listener across queries and repeated model clears', () => {
    const f = fixture(); collisionKernelRegistry.register(f.provider);
    let clear!: () => void;
    const host = { ...viewer(), on: vi.fn((_event: 'model-cleared', fn: () => void) => { clear = fn; }) };
    const owner = gapKernelScope(host);
    try {
      expect(gapKernelScope(host)).toBe(owner); expect(host.on).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 3; i++) expect(measureGapViaKernel(host, owner,
        { ...f.target, sources: f.target.sources.map(s => ({ ...s, world: s.world.slice() })) }, f.target, 0.1)).not.toBeNull();
      expect(f.provider.acquireGapPart).toHaveBeenCalledTimes(3);
      expect(f.provider.releaseHandle.mock.calls).toEqual([[7], [7], [7]]);
      clear(); expect(f.provider.clearCache).toHaveBeenCalledExactlyOnceWith(owner);
      expect(gapKernelScope(host)).toBe(owner); expect(host.on).toHaveBeenCalledTimes(1);
      clear(); expect(f.provider.releaseHandle).toHaveBeenCalledTimes(3);
      expect(f.provider.clearCache).toHaveBeenCalledTimes(2);
    } finally { releaseScope(owner); f.geometry.dispose(); }
  });
  it('reacquires source geometry from the provider on each query after replacing the mesh geometry', () => {
    const f = fixture(); collisionKernelRegistry.register(f.provider);
    const replacement = new BoxGeometry();
    try {
      expect(measureGapViaKernel(null, f.scope, f.target, f.target, 0.1)).not.toBeNull();
      f.target.sources[0].mesh.geometry = replacement;
      expect(measureGapViaKernel(null, f.scope, f.target, f.target, 0.1)).not.toBeNull();
      expect(f.provider.gap).toHaveBeenCalledTimes(2);
      expect(f.provider.acquireGapPart).toHaveBeenCalledTimes(2);
      expect(f.provider.acquireGapPart.mock.calls[1][1].mesh.geometry).toBe(replacement);
      expect(f.provider.releaseHandle.mock.calls).toEqual([[7], [7]]);
      expect(measureGapViaKernel(null, f.scope, f.target, f.target, 0.1)).not.toBeNull();
      expect(f.provider.acquireGapPart).toHaveBeenCalledTimes(3);
    } finally { releaseScope(f.scope); replacement.dispose(); f.geometry.dispose(); }
  });

  it.each(['reset', 'fail'] as const)('purges provider cache on %s after the gap scope has already released its owners', action => {
    const f = fixture(); collisionKernelRegistry.register(f.provider);
    try {
      expect(measureGapViaKernel(null, f.scope, f.target, f.target, 0.1)).not.toBeNull();
      expect(f.provider.releaseHandle).toHaveBeenCalledExactlyOnceWith(7);
      if (action === 'reset') collisionKernelRegistry.reset();
      else collisionKernelRegistry.fail('injected session failure');
      expect(f.provider.clearCache).toHaveBeenCalledExactlyOnceWith();
      expect(f.provider.releaseHandle).toHaveBeenCalledTimes(1);
    } finally { f.geometry.dispose(); }
  });
});

describe('collision kernel port, TS identity', () => {
  it('forwards original arguments and matches result, witness and every counter on seeded fixtures', () => {
    const scope = createKernelScope('identity');
    const random = makeRandom(2517);
    const spy = vi.spyOn(narrow, 'partsOverlap');
    let hits = 0, misses = 0;
    for (const mode of ['tree', 'segment', 'flat'] as const) {
      const a = part(mode), b = part(mode);
      const direct = scratch(), dispatched = scratch();
      for (let i = 0; i < 32; i++) {
        b.world.set(new Matrix4().makeRotationY(random()).setPosition(i % 2 ? 2 : 0.15, 0.07, 0.04).elements);
        for (const reference of [undefined, 1]) {
          const hit = narrow.partsOverlap(a, b, 0, TOUCH_EPS, direct.counters, direct.witness, reference);
          expect(overlapParts(scope, a, b, 0, TOUCH_EPS, dispatched.counters, dispatched.witness, reference)).toBe(hit);
          expect(spy).toHaveBeenLastCalledWith(a, b, 0, TOUCH_EPS, dispatched.counters, dispatched.witness, reference);
          expect(dispatched).toEqual(direct);
          if (hit) hits++; else misses++;
        }
      }
    }
    expect(hits).toBeGreaterThan(0); expect(misses).toBeGreaterThan(0);
    releaseScope(scope);
  });

  it('leaves empty and non-finite input handling to the unchanged TS path', () => {
    const a = part(), b = part(), scope = createKernelScope('bad-input');
    for (const value of [NaN, Infinity, -Infinity]) {
      a.world[0] = value;
      const direct = scratch(), dispatched = scratch();
      expect(overlapParts(scope, a, b, 0, TOUCH_EPS, dispatched.counters, dispatched.witness))
        .toBe(narrow.partsOverlap(a, b, 0, TOUCH_EPS, direct.counters, direct.witness));
      expect(dispatched).toEqual(direct);
    }
    a.intervalCount = 0;
    expect(overlap(scope, a, b)).toBe(false);
  });
});

describe('provider dispatch and ownership', () => {
  it('passes ordered matrices and reference scale, caches acquisitions, never uses batch or touches TS hints', () => {
    const provider = fakeProvider(1), scope = createKernelScope('provider'), a = part(), b = part();
    collisionKernelRegistry.register(provider);
    const s = scratch(), before = structuredClone(s);
    for (let i = 0; i < 3; i++) expect(overlapParts(scope, b, a, 0.001, TOUCH_EPS, s.counters, s.witness, 2)).toBe(true);
    expect(provider.overlap).toHaveBeenLastCalledWith(1, 2, b.world, a.world, 0.001, TOUCH_EPS, 2);
    expect(provider.acquirePart).toHaveBeenCalledTimes(2);
    expect(provider.overlapBatch).not.toHaveBeenCalled();
    expect(s).toEqual(before);
    expect(collisionKernelStatus()).toMatchObject({ mode: 'rust', parts: 2, bytes: 200, buildMs: 4 });
    releaseScope(scope);
  });

  it('negative status repeats this pair in TS and counts every fallback, warning once per reason', () => {
    const provider = fakeProvider(-7), scope = createKernelScope('negative'), a = part(), b = part();
    collisionKernelRegistry.register(provider);
    const direct = scratch(), dispatched = scratch();
    for (let i = 0; i < 2; i++) {
      expect(overlapParts(scope, a, b, 0, TOUCH_EPS, dispatched.counters, dispatched.witness))
        .toBe(narrow.partsOverlap(a, b, 0, TOUCH_EPS, direct.counters, direct.witness));
      expect(dispatched).toEqual(direct);
    }
    expect(collisionKernelStatus()).toMatchObject({ mode: 'rust', reason: 'overlap status -7', fallbacks: 2 });
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('0 declines a part once per scope and keeps pairs using that part on TS', () => {
    const provider = fakeProvider(1), scope = createKernelScope('declined'), a = part(), b = part();
    provider.acquirePart.mockReturnValue(0);
    collisionKernelRegistry.register(provider);
    const expected = narrow.partsOverlap(a, b, 0, TOUCH_EPS, scratch().counters);
    expect(overlap(scope, a, b)).toBe(expected); expect(overlap(scope, a, b)).toBe(expected);
    expect(provider.acquirePart).toHaveBeenCalledTimes(1);
    expect(provider.overlap).not.toHaveBeenCalled();
    expect(collisionKernelStatus().fallbacks).toBe(2);
    releaseScope(scope); expect(provider.releaseHandle).not.toHaveBeenCalled();
  });

  it('evicts both parts after one stale status and acquires fresh handles on the next call', () => {
    const scope = createKernelScope('stale-retry'), a = part(), b = part();
    const expected = narrow.partsOverlap(a, b, 0, TOUCH_EPS, scratch().counters);
    const provider = fakeProvider(expected ? 1 : 0);
    let next = 0;
    provider.acquirePart.mockImplementation(() => ++next);
    provider.overlap.mockReturnValueOnce(-3);
    collisionKernelRegistry.register(provider);
    const ts = vi.spyOn(narrow, 'partsOverlap');
    expect(overlap(scope, a, b)).toBe(expected);
    expect(ts).toHaveBeenCalledTimes(1);
    expect(provider.releaseHandle.mock.calls).toEqual([[1], [2]]);
    expect(provider.acquirePart).toHaveBeenCalledTimes(2);
    expect(collisionKernelRegistry.state).toBe('ready');

    expect(overlap(scope, a, b)).toBe(expected);
    expect(provider.acquirePart).toHaveBeenCalledTimes(4);
    expect(provider.overlap).toHaveBeenLastCalledWith(3, 4, a.world, b.world, 0, TOUCH_EPS, undefined);
    expect(ts).toHaveBeenCalledTimes(1);
    expect(overlap(scope, a, b)).toBe(expected);
    expect(provider.acquirePart).toHaveBeenCalledTimes(4);
    releaseScope(scope);
    expect(provider.releaseHandle.mock.calls).toEqual([[1], [2], [3], [4]]);
  });

  it('caches a decline returned by reacquisition after a stale status', () => {
    const provider = fakeProvider(1), scope = createKernelScope('stale-then-declined'), a = part(), b = part();
    const expected = narrow.partsOverlap(a, b, 0, TOUCH_EPS, scratch().counters);
    provider.overlap.mockReturnValueOnce(-3);
    collisionKernelRegistry.register(provider);
    expect(overlap(scope, a, b)).toBe(expected);
    provider.acquirePart.mockReturnValue(0);
    expect(overlap(scope, a, b)).toBe(expected);
    expect(overlap(scope, a, b)).toBe(expected);
    expect(provider.acquirePart).toHaveBeenCalledTimes(3);
    expect(provider.overlap).toHaveBeenCalledTimes(1);
    releaseScope(scope);
    expect(provider.releaseHandle.mock.calls).toEqual([[1], [2]]);
  });

  it('stale eviction releases only this scope aliases and preserves another scope sharing their handle', () => {
    const provider = fakeProvider(1), one = createKernelScope('stale-aliases'), two = createKernelScope('other-owner');
    const a = part(), b = part(); provider.acquirePart.mockReturnValue(7);
    collisionKernelRegistry.register(provider);
    overlap(two, a, b);
    provider.overlap.mockReturnValueOnce(-3);
    expect(overlap(one, a, b)).toBe(narrow.partsOverlap(a, b, 0, TOUCH_EPS, scratch().counters));
    expect(provider.releaseHandle).not.toHaveBeenCalled();
    overlap(two, a, b); expect(provider.acquirePart).toHaveBeenCalledTimes(4);
    overlap(one, a, b); expect(provider.acquirePart).toHaveBeenCalledTimes(6);
    releaseScope(two); expect(provider.releaseHandle).not.toHaveBeenCalled();
    releaseScope(one); expect(provider.releaseHandle.mock.calls).toEqual([[7]]);
  });

  it('slow position readers stay on TS without acquiring provider handles', () => {
    const provider = fakeProvider(1), scope = createKernelScope('slow'), a = part(), b = part();
    const position = a.position!;
    a.positionReader = { count: position.length / 3, getX: i => position[i * 3],
      getY: i => position[i * 3 + 1], getZ: i => position[i * 3 + 2] };
    a.position = null;
    collisionKernelRegistry.register(provider);
    expect(overlap(scope, a, b)).toBe(narrow.partsOverlap(a, b, 0, TOUCH_EPS, scratch().counters));
    expect(provider.acquirePart).not.toHaveBeenCalled();
  });

  it('shares each handle across scopes, releasing only after its last owner (idempotent)', () => {
    const provider = fakeProvider(), first = createKernelScope('first'), second = createKernelScope('second');
    const a = part(), b = part(); collisionKernelRegistry.register(provider);
    overlap(first, a, b); overlap(second, a, b);
    releaseScope(first); releaseScope(first);
    expect(provider.releaseHandle).not.toHaveBeenCalled();
    overlap(second, a, b); expect(provider.acquirePart).toHaveBeenCalledTimes(4);
    releaseScope(second);
    expect(provider.releaseHandle.mock.calls).toEqual([[1], [2]]);
  });

  it('selectively releases parts across scopes while keeping all other cached handles', () => {
    const provider = fakeProvider(), one = createKernelScope('one'), two = createKernelScope('two');
    const a = part(), b = part(); collisionKernelRegistry.register(provider);
    overlap(one, a, b); overlap(two, a, b);
    releaseParts(one, [a, a, part()]); expect(provider.releaseHandle).not.toHaveBeenCalled();
    overlap(one, b, b); expect(provider.acquirePart).toHaveBeenCalledTimes(4);
    releaseParts(two, [a]); expect(provider.releaseHandle.mock.calls).toEqual([[1]]);
    releaseParts(one, [b]); expect(provider.releaseHandle).toHaveBeenCalledTimes(1);
    releaseScope(two); expect(provider.releaseHandle.mock.calls).toEqual([[1], [2]]);
    releaseScope(one); expect(provider.releaseHandle).toHaveBeenCalledTimes(2);
  });

  it('keeps a shared handle until the last part alias in its last scope is released', () => {
    const provider = fakeProvider(), one = createKernelScope('aliases'), two = createKernelScope('other');
    const a = part(), b = part(); provider.acquirePart.mockReturnValue(7);
    collisionKernelRegistry.register(provider); overlap(one, a, b); overlap(two, a, b);
    releaseParts(one, [a]); releaseScope(two);
    expect(provider.releaseHandle).not.toHaveBeenCalled();
    overlap(one, b, b); expect(provider.acquirePart).toHaveBeenCalledTimes(4);
    releaseParts(one, [b, b]); expect(provider.releaseHandle.mock.calls).toEqual([[7]]);
    releaseScope(one); expect(provider.releaseHandle).toHaveBeenCalledTimes(1);
  });

  it.each(['acquire', 'overlap'] as const)('a trap in %s invalidates every scope, repeats TS, and disables late registration', (where) => {
    const provider = fakeProvider(), one = createKernelScope('one'), two = createKernelScope('two');
    const a = part(), b = part(); collisionKernelRegistry.register(provider);
    overlap(one, a, b); overlap(two, a, b);
    if (where === 'acquire') provider.acquirePart.mockImplementationOnce(() => { throw new Error('trap'); });
    else provider.overlap.mockImplementationOnce(() => { throw new Error('trap'); });
    const c = where === 'acquire' ? part() : a;
    const direct = scratch(), dispatched = scratch();
    beginKernelQuery();
    try {
      expect(overlapParts(one, c, b, 0, TOUCH_EPS, dispatched.counters, dispatched.witness))
        .toBe(narrow.partsOverlap(c, b, 0, TOUCH_EPS, direct.counters, direct.witness));
      expect(dispatched).toEqual(direct);
      expect(collisionKernelRegistry.state).toBe('failed');
      expect(collisionKernelStatus()).toMatchObject({ mode: 'ts', parts: 0, bytes: 0, fallbacks: 1 });
      collisionKernelRegistry.register(fakeProvider(1));
      const calls = provider.overlap.mock.calls.length;
      overlap(two, a, b); expect(provider.overlap).toHaveBeenCalledTimes(calls);
    } finally { endKernelQuery(); }
    expect(provider.releaseHandle.mock.calls).toEqual([[1], [2]]);
    expect(console.warn).toHaveBeenCalledTimes(1);
    releaseScope(one); releaseScope(two);
    expect(provider.releaseHandle).toHaveBeenCalledTimes(2);
    // The very same scope has no stale Part -> handle mapping after failure.
    collisionKernelRegistry.reset(); collisionKernelRegistry.register(provider);
    const acquired = provider.acquirePart.mock.calls.length;
    overlap(one, a, b); expect(provider.acquirePart).toHaveBeenCalledTimes(acquired + 2);
  });

  it('a release trap fails closed and still attempts other live handles once', () => {
    const provider = fakeProvider(), scope = createKernelScope('release');
    collisionKernelRegistry.register(provider); overlap(scope, part(), part());
    provider.releaseHandle.mockImplementationOnce(() => { throw new Error('release trap'); });
    releaseScope(scope);
    expect(collisionKernelRegistry.state).toBe('failed');
    expect(provider.releaseHandle.mock.calls).toEqual([[1], [2]]);
  });

  it('rejects incompatible ABI and reports stats exceptions without escaping', () => {
    const provider = fakeProvider(); provider.abiVersion = 1;
    collisionKernelRegistry.register(provider);
    expect(collisionKernelRegistry.failureDetail).toBe('ABI mismatch');
    collisionKernelRegistry.reset(); provider.abiVersion = 2; collisionKernelRegistry.register(provider);
    provider.stats.mockImplementation(() => { throw new Error('stats trap'); });
    expect(collisionKernelStatus()).toMatchObject({ mode: 'ts', parts: 0, fallbacks: 1 });
  });
});

describe('query snapshots and lazy activation', () => {
  it('projects budget provenance into the real status answer, including Community and not loaded', () => {
    const host = viewer(false);
    expect(collisionKernelStatus(host)).toMatchObject({ mode: 'ts', budgetBytes: 0, budgetSource: 'auto', deviceMemoryGB: null });
    expect(host.features.ensure).not.toHaveBeenCalled();
    collisionKernelRegistry.expect();
    expect(collisionKernelStatus()).toMatchObject({ reason: 'loading', budgetSource: 'auto', deviceMemoryGB: null });
    const provider = fakeProvider();
    const stats = { ...provider.stats(), budgetBytes: 400 * 1024 * 1024, budgetSource: 'dev-flag' as const, deviceMemoryGB: 16 };
    provider.stats.mockReturnValue(stats);
    collisionKernelRegistry.register(provider);
    expect(collisionKernelStatus()).toMatchObject({ mode: 'rust', budgetBytes: stats.budgetBytes, budgetSource: 'dev-flag', deviceMemoryGB: 16 });
    expect(provider.acquirePart).not.toHaveBeenCalled(); expect(host.features.ensure).not.toHaveBeenCalled();
    const codeStats = { ...stats, budgetSource: 'code' as const };
    provider.stats.mockReturnValue(codeStats);
    expect(collisionKernelStatus()).toMatchObject({ budgetSource: 'code', budgetBytes: stats.budgetBytes });
  });

  it('replaces providers without resetting diagnostics, viewer requests or warning deduplication', () => {
    const host = viewer(), first = { ...fakeProvider(1), releasePending: vi.fn() }, next = fakeProvider(1);
    requestCollisionKernel(host, 'collision.checkPose');
    collisionKernelRegistry.register(first);
    const scope = createKernelScope('replacement'), a = part(), b = part();
    first.acquirePart.mockReturnValueOnce(0);
    overlap(scope, a, b); // permanent decline emits one diagnostic
    const before = collisionKernelStatus();
    expect(overlap(createKernelScope('old handles'), part(), part())).toBe(true);
    expect(collisionKernelRegistry.replaceProvider(next)).toBe(true);
    expect(collisionKernelRegistry.state).toBe('pending'); expect(collisionKernelRegistry.provider).toBeNull();
    expect(first.releasePending).toHaveBeenCalled(); expect(first.releaseHandle).toHaveBeenCalledTimes(2);
    expect(first.clearCache).toHaveBeenCalledTimes(1);
    // A late, unapproved old load cannot republish itself.
    collisionKernelRegistry.register(first); expect(collisionKernelRegistry.provider).toBeNull();
    collisionKernelRegistry.register(next);
    expect(collisionKernelStatus()).toMatchObject({ mode: 'rust', fallbacks: before.fallbacks, reason: before.reason });
    requestCollisionKernel(host, 'collision.checkPose'); expect(host.features.ensure).toHaveBeenCalledTimes(1);
    next.acquirePart.mockReturnValueOnce(0);
    overlap(scope, a, b); // old permanent decline mapping was released
    expect(next.acquirePart).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalledTimes(1);
    collisionKernelRegistry.fail('sticky failure');
    expect(collisionKernelRegistry.replaceProvider(first)).toBe(false);
    expect(collisionKernelRegistry.state).toBe('failed');
  });

  it('keys a port budget decline to the budget value as well as the free-capacity epoch', () => {
    const provider = { ...fakeProvider(1), budgetEpoch: 0, budgetBytes: 150 * 1024 * 1024 };
    provider.acquirePart.mockReturnValueOnce(-2);
    collisionKernelRegistry.register(provider);
    const scope = createKernelScope('budget identity'), a = part(), b = part();
    overlap(scope, a, b); expect(provider.acquirePart).toHaveBeenCalledTimes(1);
    overlap(scope, a, b); expect(provider.acquirePart).toHaveBeenCalledTimes(1);
    // Model a fresh budget identity at the public provider seam; production
    // providers capture their immutable value at construction on the next load.
    provider.budgetBytes = 250 * 1024 * 1024;
    expect(overlap(scope, a, b)).toBe(true);
    expect(provider.acquirePart).toHaveBeenCalledTimes(3);
    releaseScope(scope);
  });

  it('registration within a nested TS query takes effect only after the outer query ends', () => {
    const provider = fakeProvider(1), scope = createKernelScope('snapshot'), a = part(), b = part();
    beginKernelQuery();
    try {
      collisionKernelRegistry.register(provider);
      beginKernelQuery();
      try { overlap(scope, a, b); } finally { endKernelQuery(); }
      overlap(scope, a, b); expect(provider.overlap).not.toHaveBeenCalled();
    } finally { endKernelQuery(); }
    beginKernelQuery();
    try { expect(overlap(scope, a, b)).toBe(true); } finally { endKernelQuery(); }
    expect(provider.overlap).toHaveBeenCalledTimes(1);
  });

  it('requests at most once per viewer with the explicit command trigger, never awaited', async () => {
    const v = viewer(); let settle!: () => void;
    v.features.ensure.mockImplementation(() => new Promise<void>(resolve => { settle = resolve; }));
    expect(requestCollisionKernel(v, 'collision.checkPose')).toBeUndefined();
    requestCollisionKernel(v, 'collision.overlap');
    expect(v.features.ensure).toHaveBeenCalledExactlyOnceWith('collision-kernel', 'command:collision.checkPose');
    expect(collisionKernelRegistry.state).toBe('pending');
    const other = viewer(); requestCollisionKernel(other, 'collision.overlap');
    expect(other.features.ensure).toHaveBeenCalledTimes(1);
    settle(); await Promise.resolve();
  });

  it('an undeclared feature is a no-op, including status reads', () => {
    const v = viewer(false);
    collisionKernelStatus(v); expect(v.features.isDeclared).not.toHaveBeenCalled();
    requestCollisionKernel(v, 'collision.checkPose'); requestCollisionKernel(v, 'collision.checkPose');
    expect(v.features.ensure).not.toHaveBeenCalled(); expect(collisionKernelRegistry.state).toBe('idle');
  });

  it('reads the dev flag once per viewer, never requests, and overrides even an existing provider', () => {
    const getItem = vi.fn(() => '0'); vi.stubGlobal('localStorage', { getItem });
    const v = viewer(), provider = fakeProvider(1); collisionKernelRegistry.register(provider);
    const scope = createKernelScope('disabled'), a = part(), b = part();
    requestCollisionKernel(v, 'collision.checkPose'); getItem.mockReturnValue('1');
    requestCollisionKernel(v, 'collision.overlap');
    beginKernelQuery(v);
    try { overlap(scope, a, b); } finally { endKernelQuery(); }
    expect(provider.overlap).not.toHaveBeenCalled(); expect(v.features.ensure).not.toHaveBeenCalled();
    expect(getItem).toHaveBeenCalledExactlyOnceWith('rv.collision.wasm');
    expect(collisionKernelStatus(v)).toMatchObject({ mode: 'ts', reason: 'disabled by rv.collision.wasm' });
    const enabled = viewer(); beginKernelQuery(enabled);
    try { overlap(scope, a, b); } finally { endKernelQuery(); }
    expect(provider.overlap).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('counts and swallows feature failure (synchronous=%s), without retry', async synchronous => {
    const v = viewer(); v.features.ensure.mockImplementation(() => {
      if (synchronous) throw new Error('load failed');
      return Promise.reject(new Error('load failed'));
    });
    requestCollisionKernel(v, 'collision.checkPose'); await Promise.resolve();
    expect(collisionKernelStatus()).toMatchObject({ mode: 'ts', fallbacks: 1 });
    expect(collisionKernelRegistry.state).toBe('failed');
    requestCollisionKernel(v, 'collision.overlap'); expect(v.features.ensure).toHaveBeenCalledTimes(1);
  });

  it('a disabled nested viewer stays TS and restores the outer ready snapshot', () => {
    vi.stubGlobal('localStorage', { getItem: () => '0' });
    const disabled = viewer(), p = fakeProvider(1), scope = createKernelScope('nested-disabled');
    const a = part(), b = part(); collisionKernelRegistry.register(p);
    // A status read may read the flag, but never activates a feature.
    expect(collisionKernelStatus(disabled).mode).toBe('ts');
    expect(disabled.features.ensure).not.toHaveBeenCalled();
    beginKernelQuery();
    try {
      beginKernelQuery(disabled);
      try { overlap(scope, a, b); } finally { endKernelQuery(); }
      expect(p.overlap).not.toHaveBeenCalled();
      overlap(scope, a, b); expect(p.overlap).toHaveBeenCalledTimes(1);
    } finally { endKernelQuery(); }
  });
});
