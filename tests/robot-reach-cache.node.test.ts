// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import type { RVIKPath } from '../src/core/engine/rv-ik-path';
import { RobotReachCache, type RobotReachResult } from '../src/core/engine/rv-robot-reach-cache';
import { robotReachCacheFor } from '../src/core/engine/rv-robot-reach-cache';
import { watchRobotReachCache } from '../src/core/hmi/robot-reach-events';
import type { RVViewer } from '../src/core/rv-viewer';
import { RvDocument } from '../src/core/ops/rv-document';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';

const path = () => ({ node: new Object3D() }) as RVIKPath;
const good = (): RobotReachResult => ({ targets: [{ index: 0, reachable: true, nearLimit: [], singularity: { near: null } }] });

describe('robot reach cache: geometry from ik.path.check only', () => {
  it('reads unknown without creating entries or invoking a check', () => {
    const cache = new RobotReachCache(), p = path(), check = vi.fn(good);
    const before = cache.read(p);
    for (let i = 0; i < 100; i++) expect(cache.read(p)).toBe(before);
    expect(before.state).toBe('unknown'); expect(cache.size).toBe(0); expect(check).not.toHaveBeenCalled();
    cache.write(p, check());
    for (let i = 0; i < 100; i++) expect(cache.read(p).state).toBe('ok');
    expect(check).toHaveBeenCalledOnce();
  });
  it.each([
    ['ok', good(), undefined, undefined],
    ['unknown', { targets: [{ index: 0, reachable: null, singularity: { near: 'wrist' } }] }, 'solver-unavailable', undefined],
    ['unknown', { targets: [] }, 'no-targets', undefined],
    ['warn', { targets: [{ index: 2, reachable: true, nearLimit: [{ axis: 1 }] }] }, 'joint-reserve', 2],
    ['warn', { targets: [{ index: 3, reachable: true, singularity: { near: 'wrist' } }] }, 'singularity', 3],
    ['error', { targets: [{ index: 1, reachable: false, code: 'joint-limits' }] }, 'joint-limits', 1],
    ['error', { targets: [{ index: 0, reachable: null }, { index: 1, reachable: false }] }, 'unreachable', 1],
    ['error', { ...good(), collision: { checked: 'partial', hits: [{ segment: 2 }] } }, 'collision', 2],
    ['error', { targets: [{ index: 0, reachable: null }], collision: { checked: true, hits: [{ segment: 0 }] } }, 'collision', 0],
    ['ok', { ...good(), collision: { checked: false, hits: [] } }, undefined, undefined],
    ['ok', { ...good(), collision: { checked: true, hits: [] } }, undefined, undefined],
  ] as const)('maps %s from existing diagnostics', (state, result, reason, firstProblem) => {
    const cache = new RobotReachCache(), p = path(); cache.write(p, result);
    const entry = cache.read(p);
    expect(entry.state).toBe(state); expect(entry.reason).toBe(reason); expect(entry.firstProblem).toBe(firstProblem); expect(entry.revision).toBe(1);
  });
  it.each([false, true, 'partial'] as const)('preserves collision coverage (%s) and its reason independently of reachability', checked => {
    const cache = new RobotReachCache(), p = path();
    const collision = { checked, hits: [], ...(checked === false ? { reason: 'No collision manager available' } : {}) };
    cache.write(p, { ...good(), collision });
    expect(cache.read(p)).toMatchObject({ state: 'ok', collisionChecked: checked, collisionReason: collision.reason });
    cache.invalidate(); expect(cache.read(p)).toEqual({ state: 'stale', revision: 2 });
    cache.write(p, good());
    expect(cache.read(p)).toEqual({ state: 'ok', revision: 3 });
  });
  it.each([
    ['warn', { targets: [{ index: 2, reachable: true, nearLimit: [{ axis: 1 }] }] }, 'joint-reserve', 2],
    ['error', { targets: [{ index: 1, reachable: false }] }, 'unreachable', 1],
  ] as const)('keeps %s diagnostics when collision was not checked', (state, result, reason, firstProblem) => {
    const cache = new RobotReachCache(), p = path();
    cache.write(p, { ...result, collision: { checked: false, reason: 'No collision manager available', hits: [] } });
    expect(cache.read(p)).toMatchObject({ state, reason, firstProblem,
      collisionChecked: false, collisionReason: 'No collision manager available' });
  });
  it.each([true, false, null] as const)('reports collision hits as error independently of the solver (reachable: %s)', reachable => {
    const cache = new RobotReachCache(), p = path();
    cache.write(p, { targets: [{ index: 3, reachable }], collision: { checked: true, hits: [{ segment: 1 }] } });
    expect(cache.read(p)).toEqual({ state: 'error', reason: reachable === false ? 'unreachable' : 'collision',
      firstProblem: reachable === false ? 3 : 1, collisionChecked: true, collisionReason: undefined, revision: 1 });
  });
  it('keeps a confirmed collision red with no solver even when the check is partial', () => {
    const cache = new RobotReachCache(), p = path();
    cache.write(p, { targets: [{ index: 0, reachable: null }], collision: { checked: 'partial', hits: [{ segment: 2 }] } });
    expect(cache.read(p)).toMatchObject({ state: 'error', reason: 'collision', firstProblem: 2 });
  });
  it('ignores runtime fallback, missing replay angles, speed, dt and live solver budget', () => {
    const cache = new RobotReachCache(), p = path();
    cache.write(p, { ...good(), ok: false, issues: [{ index: 0, code: 'lin-fallback' }, { index: 0, code: 'no-angles' }],
      liveSolve: 'budget-exhausted' } as RobotReachResult);
    expect(cache.read(p).state).toBe('ok');
  });
  it('keeps identical names and file ids in different live occurrences independent', () => {
    const cache = new RobotReachCache(), a = path(), b = path();
    for (const p of [a, b]) { p.node.name = 'Program1'; p.node.userData.nodeId = 'same-file-id'; }
    cache.write(a, good()); cache.write(b, { targets: [{ index: 0, reachable: false }] });
    expect(cache.read(a).state).toBe('ok'); expect(cache.read(b).state).toBe('error');
    // Rebuilt component, same occurrence node.
    expect(cache.read({ node: a.node } as RVIKPath).state).toBe('ok');
  });
  it('invalidates to stale, clears obsolete problem indexes and increments revision', () => {
    const cache = new RobotReachCache(), p = path(); cache.write(p, { targets: [{ index: 1, reachable: false }] });
    cache.invalidate(); expect(cache.read(p)).toEqual({ state: 'stale', revision: 2 });
    cache.write(p, good()); expect(cache.read(p)).toMatchObject({ state: 'ok', revision: 3 });
    cache.clear(); expect(cache.size).toBe(0); expect(cache.read(p).state).toBe('unknown');
  });
  it('joins identical arguments only and cancels all variants for an occurrence', async () => {
    const cache = new RobotReachCache(), p = path(), signals: AbortSignal[] = [];
    const run = (signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<RobotReachResult>(resolve => signal.addEventListener('abort', () => resolve(good())));
    };
    const a = cache.check(p, run, 'limitMargin=.1');
    expect(cache.check(p, run, 'limitMargin=.1')).toBe(a);
    const b = cache.check(p, run, 'limitMargin=.2');
    expect(b).not.toBe(a);
    expect(signals).toHaveLength(2);
    cache.cancel(p);
    await Promise.all([a, b]);
    expect(signals.every(s => s.aborted)).toBe(true);
    expect(cache.isChecking(p)).toBe(false);
    expect(cache.read(p).state).toBe('unknown');
  });
  it('joins one pending check per occurrence and rejects late answers after invalidation or model clear', async () => {
    const cache = new RobotReachCache(), p = path(); let finish!: (r: RobotReachResult) => void;
    const check = vi.fn(() => new Promise<RobotReachResult>(resolve => { finish = resolve; }));
    const a = cache.check(p, check), b = cache.check(p, check);
    expect(cache.isChecking(p)).toBe(true); expect(check).toHaveBeenCalledOnce();
    cache.invalidate(); finish(good()); await Promise.all([a, b]);
    expect(cache.read(p).state).toBe('stale'); expect(cache.isChecking(p)).toBe(false);
    let signal!: AbortSignal;
    const c = cache.check(p, s => { signal = s; return new Promise<RobotReachResult>(resolve => { finish = resolve; }); });
    cache.clear(); expect(signal.aborted).toBe(true); expect(cache.isChecking(p)).toBe(false);
    finish(good()); await c; expect(cache.size).toBe(0);
  });
  it('releases a failed check so an unknown entry can be retried', async () => {
    const cache = new RobotReachCache(), p = path();
    await expect(cache.check(p, async () => { throw new Error('unavailable'); })).rejects.toThrow('unavailable');
    expect(cache.isChecking(p)).toBe(false); expect(cache.read(p).state).toBe('unknown');
    await cache.check(p, async () => good()); expect(cache.read(p).state).toBe('ok');
  });
});

function eventWorld() {
  const listeners = new Map<string, Set<(payload: any) => void>>();
  const viewer = { currentModelRoot: new Object3D(), on(event: string, fn: (payload: any) => void) {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)!.add(fn); return () => { listeners.get(event)!.delete(fn); };
  } } as RVViewer;
  const cache = robotReachCacheFor(viewer), changed = vi.fn(), watch = watchRobotReachCache(viewer, changed), p = path();
  viewer.currentModelRoot!.add(p.node);
  const emit = (event: string, payload: unknown = {}) => { for (const fn of listeners.get(event) ?? []) fn(payload); };
  return { viewer, cache, p, emit, watch, changed, listeners };
}
describe('event-driven reachability invalidation', () => {
  it.each([
    ['component-field-changed', { nodePath: 'Point', componentType: 'IKTarget', fieldName: 'AxisPos' }],
    ['component-field-changed', { nodePath: 'Point', componentType: 'IKTarget', fieldName: 'InterpolationToTarget' }],
    ['component-field-changed', { nodePath: 'Point', componentType: 'IKTarget', fieldName: 'Blending' }],
    ['component-field-changed', { nodePath: 'Point', componentType: 'IKTarget', fieldName: 'EnableBlending' }],
    ['component-field-changed', { nodePath: 'Point', componentType: 'IKTarget', fieldName: 'BlendRadius' }],
    ['component-field-changed', { nodePath: 'Path', componentType: 'IKPath', fieldName: 'Path' }],
    ['component-field-changed', { nodePath: 'Robot', componentType: 'RobotIK', fieldName: 'TCP' }],
    ['component-field-changed', { nodePath: 'Robot/A1', componentType: 'Drive', fieldName: 'LowerLimit' }],
    ['component-reloaded', { nodePath: 'Point' }],
    ['editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [] }],
    ['layout-transform-update', { path: 'Placement', position: [1, 0, 0], rotation: [0, 0, 0] }],
    ['layout-drag-tick', { node: new Object3D() }],
    ['layout-drag-end', { node: new Object3D() }],
    ['layout-content-added', { root: new Object3D() }],
    ['layout-content-removed', { root: new Object3D(), path: null }],
    ['placements-materialized', {}], ['drives-changed', {}],
  ])('%s invalidates existing entries without computing', (event, payload) => {
    const f = eventWorld();
    try {
      f.cache.write(f.p, good()); const revision = f.cache.read(f.p).revision;
      f.emit(event, payload); expect(f.cache.read(f.p)).toEqual({ state: 'stale', revision: revision + 1 });
      expect(f.changed).toHaveBeenCalledTimes(2);
    } finally { f.watch.dispose(); }
  });
  it('does not invalidate geometry for speed, timestep, live budget or replay-only edits', () => {
    const f = eventWorld();
    try {
      f.cache.write(f.p, good()); const entry = f.cache.read(f.p);
      for (const [componentType, fieldName] of [['IKPath', 'SpeedOverride'], ['IKTarget', 'LinearSpeedToTarget'], ['Drive', 'TargetSpeed']]) {
        f.emit('component-field-changed', { nodePath: 'Any', componentType, fieldName });
      }
      expect(f.cache.read(f.p)).toBe(entry);
    } finally { f.watch.dispose(); }
  });
  it('coalesces drag ticks and the final commit without repeatedly publishing stale', async () => {
    const previous = getSceneStore();
    const doc = new RvDocument({ id: 'drag', name: 'Drag', mode: 'scene', executor: { async applyForward() {}, async applyInverse() {} } });
    setSceneStore({ document: doc } as SceneStore);
    const f = eventWorld();
    try {
      f.cache.write(f.p, good()); f.changed.mockClear();
      f.emit('layout-drag-start', { node: f.p.node });
      for (let i = 0; i < 20; i++) f.emit('layout-drag-tick', { node: f.p.node });
      expect(f.cache.read(f.p).state).toBe('stale'); expect(f.changed).toHaveBeenCalledOnce();
      f.emit('layout-drag-end', { node: f.p.node });
      await doc.applyOp({ id: 'drag-end', ts: 1, schemaV: 1, kind: 'transformNode', nodePath: 'Point',
        transform: { position: [1, 0, 0], quaternion: [0, 0, 0, 1] }, prev: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] } });
      expect(f.cache.read(f.p).state).toBe('stale'); expect(f.changed).toHaveBeenCalledOnce();
    } finally { f.watch.dispose(); doc.dispose(); setSceneStore(previous as SceneStore); }
  });
  it('invalidates a result computed during a drag at its end', () => {
    const f = eventWorld();
    try {
      f.cache.write(f.p, good()); f.emit('layout-drag-start', { node: f.p.node });
      f.emit('layout-drag-tick', { node: f.p.node });
      f.cache.write(f.p, good()); f.changed.mockClear();
      for (let i = 0; i < 20; i++) f.emit('layout-drag-tick', { node: f.p.node });
      expect(f.changed).not.toHaveBeenCalled();
      f.emit('layout-drag-end', { node: f.p.node });
      expect(f.cache.read(f.p).state).toBe('stale'); expect(f.changed).toHaveBeenCalledOnce();
    } finally { f.watch.dispose(); }
  });
  it('rejects a recheck started from stale during a drag when the drag ends', async () => {
    const f = eventWorld();
    let complete!: (r: RobotReachResult) => void;
    try {
      f.cache.write(f.p, good()); f.emit('layout-drag-start', { node: f.p.node });
      f.emit('layout-drag-tick', { node: f.p.node });
      const pending = f.cache.check(f.p, () => new Promise<RobotReachResult>(resolve => { complete = resolve; }));
      f.emit('layout-drag-end', { node: f.p.node });
      complete(good()); await pending;
      expect(f.cache.read(f.p).state).toBe('stale'); expect(f.cache.isChecking(f.p)).toBe(false);
    } finally { f.watch.dispose(); }
  });
  it('drops detached occurrences and aborts their pending checks on the next commit', async () => {
    const previous = getSceneStore();
    const doc = new RvDocument({ id: 'prune', name: 'Prune', mode: 'scene', executor: { async applyForward() {}, async applyInverse() {} } });
    setSceneStore({ document: doc } as SceneStore);
    const f = eventWorld(), removed = path(), checkedRemoved = path();
    let complete!: (r: RobotReachResult) => void, signal!: AbortSignal;
    try {
      f.cache.write(f.p, good()); f.viewer.currentModelRoot!.add(removed.node);
      f.viewer.currentModelRoot!.add(checkedRemoved.node); f.cache.write(checkedRemoved, good());
      const pending = f.cache.check(removed, s => { signal = s; return new Promise<RobotReachResult>(resolve => { complete = resolve; }); });
      removed.node.removeFromParent(); checkedRemoved.node.removeFromParent();
      // Even a non-geometric commit prunes; live occurrences retain their result.
      await doc.applyOp({ id: 'speed', ts: 1, schemaV: 1, kind: 'setField', nodePath: 'Path',
        componentType: 'IKPath', fieldName: 'SpeedOverride', value: .5, prev: 1 });
      expect(signal.aborted).toBe(true); expect(f.cache.size).toBe(1);
      expect(f.cache.read(checkedRemoved).state).toBe('unknown');
      expect(f.cache.isChecking(removed)).toBe(false); expect(f.cache.read(f.p).state).toBe('ok');
      complete(good()); await pending;
      expect(f.cache.read(removed).state).toBe('unknown'); expect(f.cache.size).toBe(1);
    } finally { f.watch.dispose(); doc.dispose(); setSceneStore(previous as SceneStore); }
  });
  it('clears on model change, keeps same-root announcements, and releases every event listener', async () => {
    const f = eventWorld(); let complete!: (r: RobotReachResult) => void, signal!: AbortSignal;
    f.cache.write(f.p, good()); f.emit('model-loaded'); expect(f.cache.read(f.p).state).toBe('ok');
    const pending = f.cache.check(f.p, s => { signal = s; return new Promise<RobotReachResult>(resolve => { complete = resolve; }); });
    Object.assign(f.viewer, { currentModelRoot: new Object3D() }); f.emit('model-loaded');
    expect(signal.aborted).toBe(true); expect(f.cache.size).toBe(0);
    complete(good()); await pending; expect(f.cache.read(f.p).state).toBe('unknown');
    f.cache.write(f.p, good()); f.emit('model-cleared'); expect(f.cache.size).toBe(0);
    f.watch.dispose(); expect([...f.listeners.values()].every(set => set.size === 0)).toBe(true);
    f.changed.mockClear(); f.cache.write(f.p, good()); expect(f.changed).not.toHaveBeenCalled();
  });
  it('observes actual committed point/placement edits, coalescing, undo/redo and document replacement', async () => {
    const previous = getSceneStore();
    const doc = new RvDocument({ id: 'reach', name: 'Reach', mode: 'scene', executor: { async applyForward() {}, async applyInverse() {} } });
    setSceneStore({ document: doc } as SceneStore);
    const f = eventWorld();
    const edit = (value: number) => doc.withTransaction('Point', () => doc.applyOp({ id: `point-${value}`, ts: Date.now(), schemaV: 1,
      kind: 'transformNode', nodePath: 'Point', transform: { position: [value, 0, 0], quaternion: [0, 0, 0, 1] },
      prev: { position: [0, 0, 0], quaternion: [0, 0, 0, 1] } }), { coalesce: { key: 'point' } });
    try {
      for (const action of [() => edit(1), () => edit(2), () => doc.undo(), () => doc.redo()]) {
        f.cache.write(f.p, good()); await action(); expect(f.cache.read(f.p).state).toBe('stale');
      }
      expect(doc.opCount).toBe(1);
      f.cache.write(f.p, good());
      await doc.applyOp({ id: 'interpolation', ts: Date.now(), schemaV: 1, kind: 'setField', nodePath: 'Point',
        componentType: 'IKTarget', fieldName: 'InterpolationToTarget', value: 'Linear', prev: 'PointToPoint' });
      expect(f.cache.read(f.p).state).toBe('stale');
      f.cache.write(f.p, good());
      await doc.applyOp({ id: 'speed', ts: Date.now(), schemaV: 1, kind: 'setField', nodePath: 'Path', componentType: 'IKPath', fieldName: 'SpeedOverride', value: .5, prev: 1 });
      expect(f.cache.read(f.p).state).toBe('ok');
      setSceneStore(null as unknown as SceneStore); f.watch.observeDocument();
      f.cache.write(f.p, good()); await doc.undo(); expect(f.cache.read(f.p).state).toBe('ok');
    } finally { f.watch.dispose(); doc.dispose(); setSceneStore(previous as SceneStore); }
  });
});
