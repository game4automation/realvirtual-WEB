// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene, Vector3 } from 'three';
import type { CandidateGroup, CandidatePair, CollisionCandidateProvider, PairReason } from '../src/core/engine/rv-collision-candidate-port';
import { bodyPairKey, RVCollisionManager, type CollisionMU, type CollisionViewerEvent } from '../src/core/engine/rv-collision-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import { collisionStatus } from '../src/core/hmi/session-overlay-commands';
import { __resetCollisionAlertStore } from '../src/core/hmi/collision-alert-store';
import { clearCollisionOverlapProblems, getProblems, reportCollisionOverlaps } from '../src/core/hmi/problems-store';
import { bakeTree } from './fixtures/bake-fixture';
import { bakeCollisionScene, bodyNode, boxMesh, COLLISION_UBER, FakeMU, plainGroup } from './collision-fixture';

const managers: RVCollisionManager[] = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
  __resetCollisionAlertStore();
  clearCollisionOverlapProblems();
});

function own(manager = new RVCollisionManager()): RVCollisionManager {
  managers.push(manager);
  return manager;
}

function group(root: Object3D, id: number, extra: Partial<CandidateGroup> = {}): CandidateGroup {
  return { root, id, kind: 'moving', cuts: [], role: 'Robot', includeHidden: false, ...extra };
}

function fakeProvider(groups: CandidateGroup[], pairs: CandidatePair[]) {
  return {
    id: 'test-candidates',
    derive: vi.fn((_input: Parameters<CollisionCandidateProvider['derive']>[0]) => ({ groups, pairs })),
    excludeMesh: vi.fn((_mesh: Object3D) => false),
    startContact: {
      capture: vi.fn((_key: string, _a: Object3D, _b: Object3D) => {}),
      evaluate: vi.fn((_key: string, overlap: boolean, _a: Object3D, _b: Object3D): 'allowed' | 'hit' | 'free' => overlap ? 'hit' : 'free'),
      preserveOnRebuild: vi.fn((_keys: ReadonlySet<string>) => {}),
      reset: vi.fn(), dispose: vi.fn(),
    },
  } satisfies CollisionCandidateProvider;
}

describe('collision candidate port (plan-2522 phase 1a)', () => {
  it('derives once per rebuild and restores legacy body/pair keys when removed', async () => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('A', { role: 'Robot', mover: true }),
      bodyNode('B', { role: 'Machine', mover: true, at: [5, 0, 0] }),
    ));
    const manager = own(s.manager), a = s.node('A'), b = s.node('B');
    manager.register(a, 'Robot'); manager.register(b, 'Machine');
    manager.update(0);
    // The golden's projection is private to that test. Compare the same live
    // scene before/after instead, without importing and registering its suite.
    const projection = () => ({ bodies: manager.bodies.map(b => b.key), pairs: manager.pairs.map(p => p.pairKey) });
    const legacy = projection();
    const provider = fakeProvider([group(a, 10), group(b, 20)], [{ a: 10, b: 20, reason: 'checked' }]);
    manager.setCandidateProvider(provider);
    expect(manager.isDirty).toBe(false); // scene-ready installation already captured home
    manager.update(0); manager.update(0);
    expect(provider.derive).toHaveBeenCalledTimes(1);
    const transparency = manager.getDerivedPairs();
    const groups = manager.getDerivedGroups();
    expect(groups.map(g => ({ root: g.root, kind: g.kind, parts: g.partCount }))).toEqual([
      { root: a, kind: 'moving', parts: manager.bodies[0].parts.length },
      { root: b, kind: 'moving', parts: manager.bodies[1].parts.length },
    ]);
    manager.update(0);
    expect(manager.getDerivedPairs()).toBe(transparency);
    expect(manager.getDerivedGroups()).toBe(groups);
    const derivedKeys = manager.bodies.map(b => b.key);
    expect(derivedKeys.every(key => key.startsWith('rt:'))).toBe(true);
    manager.invalidate(); manager.update(0);
    expect(provider.derive).toHaveBeenCalledTimes(2);
    expect(manager.bodies.map(b => b.key)).toEqual(derivedKeys);
    manager.setCandidateProvider(null); manager.update(0);
    expect(provider.startContact.dispose).toHaveBeenCalledTimes(1);
    expect(manager.getDerivedPairs()).toEqual([]);
    expect(manager.getDerivedGroups()).toEqual([]);
    expect(projection()).toEqual(legacy);
  });

  it.each<PairReason>(['checked', 'start-contact', 'static-static', 'same-group', 'adjacent',
    'override-ignore', 'intended-contact', 'resting-on-transport', 'gripped'])(
    'evaluates only eligible reasons: %s', (reason) => {
      const manager = own(), scene = new Scene();
      const a = boxMesh(), b = boxMesh({ pos: [0.35, 0.2, 0.1] });
      scene.add(a, b);
      const provider = fakeProvider([group(a, 1), group(b, 2)], [{ a: 1, b: 2, reason }]);
      manager.setCandidateProvider(provider); manager.update(0);
      expect(manager.getDerivedPairs()[0].reason).toBe(reason);
      const eligible = reason === 'checked' || reason === 'start-contact';
      expect(manager.pairs).toHaveLength(eligible ? 1 : 0);
      expect(manager.counters.pairsEvaluated).toBe(eligible ? 1 : 0);
      expect(manager.activePairs).toHaveLength(eligible ? 1 : 0);
    },
  );

  it('applies exclusions only during body building, in addition to community exclusions', () => {
    const manager = own(), root = new Group();
    const kept = boxMesh({ name: 'kept' }), excluded = boxMesh({ name: 'excluded' });
    const helper = boxMesh({ name: 'helper' }); helper.userData._highlightOverlay = true;
    root.add(kept, excluded, helper);
    const provider = fakeProvider([group(root, 1)], []);
    provider.excludeMesh.mockImplementation(mesh => mesh === excluded);
    manager.setCandidateProvider(provider);
    expect(provider.excludeMesh).toHaveBeenCalled(); // home capture builds once at install
    manager.update(0);
    expect(manager.bodies[0].parts.map(p => p.mesh)).toEqual([kept]);
    expect(provider.excludeMesh).not.toHaveBeenCalledWith(helper);
    const calls = provider.excludeMesh.mock.calls.length;
    manager.update(0); manager.update(0);
    expect(provider.excludeMesh).toHaveBeenCalledTimes(calls);
  });

  it('honours includeHidden per group for shared chunk ranges and tick visibility', async () => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Hidden'), bodyNode('VisiblePolicy'),
      bodyNode('Probe', { role: 'Machine', mover: true, at: [0.35, 0.2, 0.1] }),
    ));
    const manager = own(s.manager), hidden = s.node('Hidden'), normal = s.node('VisiblePolicy'), probe = s.node('Probe');
    hidden.visible = normal.visible = false;
    const provider = fakeProvider([
      group(hidden, 1, { includeHidden: true }), group(normal, 2), group(probe, 3),
    ], [{ a: 1, b: 3, reason: 'checked' }, { a: 2, b: 3, reason: 'checked' }]);
    manager.setCandidateProvider(provider); manager.update(0);
    expect(manager.bodies[0].parts.length).toBeGreaterThan(0);
    expect(manager.bodies[1].parts).toHaveLength(0);
    expect(manager.activePairs).toHaveLength(1);
    manager.invalidateVisibility(); manager.update(0);
    expect(manager.bodies[0].parts.every(p => p.visible)).toBe(true);
    expect(manager.bodies[1].parts).toHaveLength(0);
  });

  it('subtracts group cuts from shared chunks and applies exclusions to chunk meshes in the builder', async () => {
    const s = await bakeCollisionScene(bodyNode('Parent', {}, bodyNode('Child', { at: [3, 0, 0] })));
    const manager = own(s.manager), parent = s.node('Parent'), child = s.node('Child');
    const provider = fakeProvider([group(parent, 1, { cuts: [child] }), group(child, 2)], [
      { a: 1, b: 2, reason: 'checked' },
    ]);
    manager.setCandidateProvider(provider); manager.update(0);
    // Both roles live in one chunk. Partitioning must subtract segment ranges,
    // rather than counting every triangle of that shared mesh in each body.
    expect(manager.bodies.map(b => b.parts.reduce((sum, p) => sum + p.triangles, 0))).toEqual([12, 12]);
    expect(manager.bodies[0].parts[0].mesh).toBe(manager.bodies[1].parts[0].mesh);
    expect(manager.pairs).toHaveLength(1); // provider may check related moving groups
    const chunk = manager.bodies[0].parts[0].mesh;
    provider.excludeMesh.mockImplementation(mesh => mesh === chunk);
    manager.invalidate(); manager.update(0);
    expect(manager.bodies.map(b => b.parts.length)).toEqual([0, 0]);
    const calls = provider.excludeMesh.mock.calls.length;
    manager.update(0);
    expect(provider.excludeMesh).toHaveBeenCalledTimes(calls);
  });

  it('captures start contacts only at start/reset, evaluates still pairs, and preserves latches on rebuild', () => {
    const manager = own(), scene = new Scene(), a = boxMesh(), b = boxMesh({ pos: [0.35, 0.2, 0.1] });
    scene.add(a, b);
    const provider = fakeProvider([group(a, 1), group(b, 2)], [{ a: 1, b: 2, reason: 'start-contact' }]);
    provider.startContact.evaluate.mockReturnValue('allowed');
    manager.setCandidateProvider(provider); manager.update(0); manager.update(0);
    expect(provider.startContact.capture).toHaveBeenCalledTimes(1);
    expect(provider.startContact.evaluate).toHaveBeenCalledTimes(2);
    expect(manager.activePairs).toHaveLength(0);
    const key = manager.pairs[0].pairKey;
    manager.invalidate(); manager.update(0);
    expect(provider.startContact.capture).toHaveBeenCalledTimes(1);
    expect(provider.startContact.preserveOnRebuild).toHaveBeenLastCalledWith(new Set([key]));
    provider.startContact.evaluate.mockReturnValue('hit');
    manager.update(0);
    expect(manager.activePairs).toHaveLength(1);
    manager.invalidate(); manager.update(0);
    expect(manager.activePairs).toHaveLength(1);
    expect(manager.pairStateOf(manager.bodies[0].key, manager.bodies[1].key)?.state).toBe('armed');
    provider.startContact.evaluate.mockReturnValue('free');
    manager.reset(); manager.resetBaseline(); manager.update(0);
    expect(provider.startContact.reset).toHaveBeenCalled();
    expect(provider.startContact.capture).toHaveBeenCalledTimes(2);
    expect(manager.activePairs).toHaveLength(0);
    manager.clear();
    expect(provider.startContact.dispose).toHaveBeenCalledTimes(1);
    expect(manager.candidateProvider).toBeNull();
  });

  it('uses occurrence addresses for two placements of the same asset', async () => {
    const shared = bodyNode('Shared', { role: 'Machine' });
    setNodeId(shared, 'shared-node');
    const asset = plainGroup('Asset', shared);
    setNodeId(asset, 'shared-asset');
    const baked = await bakeTree(asset, { uber: COLLISION_UBER });
    const bakeRegistry = new BakeRegistry(), registry = new NodeRegistry(), scene = new Scene();
    const roots = ['placement-a', 'placement-b'].map((occurrence, i) => {
      const root = new Group(); root.name = occurrence; root.position.x = i * 5;
      setNodeId(root, occurrence);
      setAssetReference(root, { assetId: 'shared-asset', path: 'shared.glb' });
      scene.add(root); bakeRegistry.instantiate(baked, root);
      return root;
    });
    // Reference nodes belong to the parent document; their baked content is
    // indexed in separate occurrences, as placement integration does at load.
    registry.registerDocument(scene);
    for (const root of roots) registry.registerOccurrence(root, registry.contentOccurrenceOf(root)!, { contentRootId: 'shared-asset' });
    const manager = own(); manager.setGeometrySource(bakeRegistry); manager.setCandidateScene(() => registry, () => roots);
    const provider = fakeProvider(roots.map((root, i) => group(root.getObjectByName('Shared')!, i)), [{ a: 0, b: 1, reason: 'checked' }]);
    manager.setCandidateProvider(provider); manager.update(0);
    expect(manager.bodies.map(b => b.key)).toEqual(['derive:placement-a#shared-node', 'derive:placement-b#shared-node']);
    expect(provider.derive.mock.calls[0][0].roots).toEqual(roots);
    expect(manager.pairs[0].pairKey).toBe(bodyPairKey(manager.bodies[0].key, manager.bodies[1].key));
  });

  it.each([false, true])('scopes capture listeners to the provider (provider first: %s)', (providerFirst) => {
    const manager = own(), provider = fakeProvider([], []);
    const listeners = new Map<CollisionViewerEvent, Set<() => void>>();
    const subscribe = (event: CollisionViewerEvent, cb: () => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
      return () => { listeners.get(event)!.delete(cb); };
    };
    const count = () => [...listeners.values()].reduce((n, callbacks) => n + callbacks.size, 0);
    const captureListeners = () => [listeners.get('simulation-start')?.size ?? 0,
      listeners.get('simulation-reset-complete')?.size ?? 0];
    if (providerFirst) manager.setCandidateProvider(provider);
    manager.attachEvents(subscribe);
    if (!providerFirst) {
      expect(captureListeners()).toEqual([0, 0]);
      expect(count()).toBe(4);
    }
    manager.setCandidateProvider(provider);
    expect(captureListeners()).toEqual([1, 1]);
    expect(count()).toBe(6);
    manager.attachEvents(subscribe);
    expect(count()).toBe(6);
    expect(listeners.get('simulation-reset')?.size).toBe(1);
    manager.setCandidateProvider(null);
    expect(captureListeners()).toEqual([0, 0]);
    expect(count()).toBe(4);
    manager.setCandidateProvider(provider);
    expect(captureListeners()).toEqual([1, 1]);
    manager.clear();
    expect(captureListeners()).toEqual([0, 0]);
    expect(count()).toBe(0);
    manager.setCandidateProvider(provider);
    expect(count()).toBe(0); // clear also releases the subscriber capability
    manager.attachEvents(subscribe);
    expect(count()).toBe(6);
    manager.dispose();
    expect(count()).toBe(0);
  });

  it('captures at simulation start and after reset finishes, before the first moving tick', () => {
    const manager = own(), a = boxMesh(), b = boxMesh({ pos: [5, 0, 0] });
    const provider = fakeProvider([group(a, 1), group(b, 2)], [{ a: 1, b: 2, reason: 'start-contact' }]);
    const listeners = new Map<CollisionViewerEvent, () => void>();
    manager.attachEvents((event, cb) => { listeners.set(event, cb); return () => { listeners.delete(event); }; });
    const captures: number[] = [];
    provider.startContact.capture.mockImplementation(() => { captures.push(b.position.x); });
    manager.setCandidateProvider(provider);
    expect(captures).toEqual([5]); // initial scene-ready home
    listeners.get('simulation-start')!();
    expect(captures).toEqual([5, 5]);
    b.position.x = 0.35; manager.update(0);
    expect(captures).toEqual([5, 5]);
    listeners.get('simulation-reset')!();
    b.position.x = 9;
    listeners.get('simulation-start')!();
    // simulation-start runs inside the reset phases; final home and signal
    // reapplication may still follow it. Capture only the completed reset.
    expect(captures).toEqual([5, 5]);
    b.position.x = 7;
    listeners.get('simulation-reset-complete')!();
    expect(captures).toEqual([5, 5, 7]);
    manager.update(0);
    expect(captures).toEqual([5, 5, 7]);
    manager.clear();
    expect(listeners.size).toBe(0);
  });

  it('keeps MU geometry separate, cuts it from the gripper, and retains incremental role pairs', () => {
    const manager = own(), registry = new NodeRegistry(), scene = new Scene();
    const gripper = new Group(), machine = boxMesh({ pos: [5, 0, 0] });
    gripper.name = 'Gripper'; gripper.add(boxMesh());
    const muRoot = boxMesh({ pos: [0.35, 0.2, 0.1] }); gripper.add(muRoot); scene.add(gripper, machine);
    const mu = new FakeMU(42, muRoot, new Vector3(0.5, 0.5, 0.5), false) as unknown as CollisionMU;
    registry.registerNode('Gripper', gripper);
    registry.register('Grip', 'Gripper', { node: gripper, grippedMUs: [mu] });
    manager.setCandidateScene(() => registry, () => [gripper, machine]);
    manager.onMUSpawned(mu, 'Workpiece');
    const provider = fakeProvider([
      group(gripper, 1, { role: 'Tool', cuts: [muRoot] }), group(machine, 2, { role: 'Machine' }),
      group(muRoot, 3, { kind: 'mu', role: 'Workpiece' }),
    ], [{ a: 1, b: 2, reason: 'checked' }, { a: 1, b: 3, reason: 'gripped' }]);
    manager.setCandidateProvider(provider); manager.update(0);
    const muBody = manager.bodies.find(b => b.kind === 'mu')!;
    expect(muBody.key).toBe('mu:42');
    expect(manager.bodies[0].parts.some(p => p.mesh === muRoot)).toBe(false);
    expect(muBody.parts.some(p => p.mesh === muRoot)).toBe(true);
    expect(manager.pairs.some(p => p.pairKey === bodyPairKey(muBody.key, manager.bodies[1].key))).toBe(true);
    expect(manager.pairs.some(p => p.pairKey === bodyPairKey(muBody.key, manager.bodies[0].key))).toBe(false);
    expect(provider.derive.mock.calls[0][0].grippedBy(muRoot)).toBe(gripper);
    const spawnedRoot = boxMesh({ pos: [10, 0, 0] }); scene.add(spawnedRoot);
    const spawned = new FakeMU(43, spawnedRoot, new Vector3(0.5, 0.5, 0.5), false) as unknown as CollisionMU;
    manager.onMUSpawned(spawned, 'Workpiece'); manager.update(0);
    expect(provider.derive).toHaveBeenCalledTimes(1);
    expect(manager.bodies.some(b => b.key === 'mu:43')).toBe(true);
  });

  it('exposes the capability without loading collision, and makes derived status additive', async () => {
    const viewer = { collisionManager: null as RVCollisionManager | null };
    const capability = new PluginContextImpl(viewer as never).forPlugin('candidate-test').collisionCandidates;
    const provider = fakeProvider([group(boxMesh(), 1)], []);
    expect(capability.setProvider(provider)).toBe(false);
    expect(capability.getDerivedPairs()).toEqual([]);
    expect(() => { capability.invalidate(); capability.resetForSimulation(); }).not.toThrow();
    viewer.collisionManager = own();
    expect(capability.setProvider(provider)).toBe(true);
    viewer.collisionManager.update(0);
    expect(capability.getDerivedPairs()).toBe(viewer.collisionManager.getDerivedPairs());
    const status = () => collisionStatus.run({ viewer } as never, {});
    expect(await status()).toHaveProperty('derived', { groups: 1, groupsByKind: { moving: 1, static: 0, mu: 0 }, pairsByReason: {} });
    capability.setProvider(null); viewer.collisionManager.update(0);
    expect(await status()).not.toHaveProperty('derived');
  });

  it('resets candidate run state after provider selection and captures only at reset-complete', () => {
    const manager = own(), scene = new Scene(), a = boxMesh(), b = boxMesh({ pos: [0.35, 0.2, 0.1] });
    scene.add(a, b);
    const viewer = { collisionManager: manager };
    const capability = new PluginContextImpl(viewer as never).collisionCandidates;
    const events = new Map<string, Set<() => void>>();
    manager.attachEvents((event, cb) => {
      const callbacks = events.get(event) ?? new Set(); events.set(event, callbacks); callbacks.add(cb);
      return () => { callbacks.delete(cb); };
    });
    const emit = (event: string) => { for (const cb of events.get(event) ?? []) cb(); };
    const provider = fakeProvider([group(a, 1), group(b, 2)], [{ a: 1, b: 2, reason: 'checked' }]);
    capability.setProvider(provider); manager.update(0);
    expect(manager.activePairs).toHaveLength(1);
    const first = manager.bodies.map(body => body.key);
    capability.invalidate(); manager.update(0);
    expect(manager.activePairs).toHaveLength(1); // ordinary rebuild preserves latches

    const replacement = fakeProvider([group(a, 1), group(b, 2)], [{ a: 1, b: 2, reason: 'start-contact' }]);
    replacement.startContact.evaluate.mockReturnValue('allowed');
    reportCollisionOverlaps('collision-start-overlap', [{ aLabel: 'A', aRole: 'Robot', bLabel: 'B', bRole: 'Machine' }], undefined);
    expect(getProblems().some(problem => problem.code === 'collision-start-overlap')).toBe(true);
    emit('simulation-reset');
    capability.setProvider(replacement); capability.resetForSimulation();
    expect(manager.activePairs).toHaveLength(0);
    expect(manager.pairStateOf(first[0], first[1])).toBeNull();
    expect(manager.isDirty).toBe(true);
    expect(replacement.derive).not.toHaveBeenCalled();
    expect(getProblems().filter(problem => /collision-(?:detected|start-overlap|authored-overlap)/.test(problem.code ?? ''))).toEqual([]);
    emit('simulation-start');
    expect(replacement.startContact.capture).not.toHaveBeenCalled();
    emit('simulation-reset-complete');
    expect(replacement.derive).toHaveBeenCalledTimes(1);
    expect(replacement.startContact.capture).toHaveBeenCalledTimes(1);
    manager.update(0);
    expect(manager.activePairs).toHaveLength(0);

    // A cold installation starts with no provider at the beginning of reset.
    capability.setProvider(null); capability.resetForSimulation(); manager.update(0);
    replacement.startContact.capture.mockClear(); replacement.derive.mockClear();
    emit('simulation-reset');
    capability.setProvider(replacement); capability.resetForSimulation();
    emit('simulation-start'); expect(replacement.startContact.capture).not.toHaveBeenCalled();
    emit('simulation-reset-complete'); expect(replacement.startContact.capture).toHaveBeenCalledTimes(1);
  });

  it('defers a candidate run reset raised inside collision evaluation until the next tick head', () => {
    const manager = own(), scene = new Scene(), a = boxMesh(), b = boxMesh({ pos: [0.35, 0.2, 0.1] });
    scene.add(a, b);
    const provider = fakeProvider([group(a, 1), group(b, 2)], [{ a: 1, b: 2, reason: 'checked' }]);
    manager.setCandidateProvider(provider);
    let requested = false;
    manager.setHighlightHost({
      showCollision: () => { if (!requested) { requested = true; manager.resetCandidateRun(); } },
      hideCollision: () => {},
    });
    manager.update(0);
    expect(requested).toBe(true);
    expect(manager.activePairs).toHaveLength(1);
    expect(provider.derive).toHaveBeenCalledTimes(1);
    const keys = manager.bodies.map(body => body.key);
    provider.derive.mockImplementation(() => {
      expect(manager.activePairs).toHaveLength(0);
      expect(manager.pairStateOf(keys[0], keys[1])).toBeNull();
      return { groups: [group(a, 1), group(b, 2)], pairs: [{ a: 1, b: 2, reason: 'checked' }] };
    });
    manager.update(0);
    expect(provider.derive).toHaveBeenCalledTimes(2);
    expect(manager.activePairs).toHaveLength(1); // the new run can detect the still-overlapping pair
  });

  it('captures at install before the first block motion, so a new first-block contact hits', () => {
    const manager = own(), a = boxMesh(), b = boxMesh({ pos: [5, 0, 0] });
    const provider = fakeProvider([group(a, 1), group(b, 2)], [{ a: 1, b: 2, reason: 'checked' }]);
    Object.assign(provider.startContact, { captureCheckedPairs: true });
    const captured = new Set<string>();
    provider.startContact.capture.mockImplementation(key => { captured.add(key); });
    provider.startContact.evaluate.mockImplementation((key, overlap) => overlap ? captured.has(key) ? 'allowed' : 'hit' : 'free');
    manager.setCandidateProvider(provider);
    expect(provider.derive).toHaveBeenCalledTimes(1);
    expect(provider.startContact.capture).not.toHaveBeenCalled();
    b.position.set(0.35, 0.2, 0.1); // drive update in the first simulation block
    manager.markDue(); manager.flushDue();
    expect(provider.startContact.capture).not.toHaveBeenCalled();
    expect(manager.getDerivedPairs()[0].reason).toBe('checked');
    expect(manager.activePairs).toHaveLength(1);
  });

  it('finishes a full reset from a highlight callback and captures home at tick exit', () => {
    const manager = own(), a = boxMesh(), b = boxMesh({ pos: [5, 0, 0] });
    const provider = fakeProvider([group(a, 1), group(b, 2)], [{ a: 1, b: 2, reason: 'checked' }]);
    Object.assign(provider.startContact, { captureCheckedPairs: true });
    provider.startContact.evaluate.mockReturnValue('allowed');
    const events = new Map<CollisionViewerEvent, Set<() => void>>();
    manager.attachEvents((event, cb) => {
      const callbacks = events.get(event) ?? new Set(); events.set(event, callbacks); callbacks.add(cb);
      return () => { callbacks.delete(cb); };
    });
    const emit = (event: CollisionViewerEvent) => { for (const cb of events.get(event) ?? []) cb(); };
    manager.setCandidateProvider(provider);
    let requested = false;
    manager.setHighlightHost({
      showCollision: () => {
        if (requested) return;
        requested = true;
        emit('simulation-reset'); manager.resetCandidateRun();
        b.position.set(0.2, 0.1, 0.1); // full reset restores the home contact
        emit('simulation-start'); emit('simulation-reset-complete');
      }, hideCollision: () => {},
    });
    b.position.set(0.35, 0.2, 0.1); manager.update(0);
    expect(requested).toBe(true);
    expect(manager.activePairs).toHaveLength(0);
    expect(provider.startContact.capture).toHaveBeenCalledTimes(1);
    expect(manager.getDerivedPairs()[0].reason).toBe('start-contact');
    manager.update(0); manager.update(0);
    expect(provider.startContact.capture).toHaveBeenCalledTimes(1);
    expect(provider.startContact.evaluate).toHaveBeenCalledTimes(2);
    expect(manager.activePairs).toHaveLength(0);
  });

  it('reuses overlap for still latched start contacts while continuing relative-pose checks', () => {
    const manager = own(), a = boxMesh(), b = boxMesh({ pos: [0.35, 0.2, 0.1] });
    const provider = fakeProvider([group(a, 1), group(b, 2)], [{ a: 1, b: 2, reason: 'start-contact' }]);
    manager.setCandidateProvider(provider);
    const record = vi.spyOn(manager as unknown as { _recordPair(a: unknown, b: unknown): boolean }, '_recordPair');
    manager.update(0); manager.update(0); // warm body transforms
    const evaluated = manager.counters.pairsEvaluated, calls = provider.startContact.evaluate.mock.calls.length;
    for (let i = 0; i < 20; i++) manager.update(0);
    expect(manager.counters.pairsEvaluated).toBe(evaluated);
    expect(provider.startContact.evaluate).toHaveBeenCalledTimes(calls + 20);
    expect(record).toHaveBeenCalledTimes(1);
    b.position.x += 0.01; manager.update(0);
    expect(manager.counters.pairsEvaluated).toBe(evaluated + 1);
    expect(record).toHaveBeenCalledTimes(1);
    const [first, second] = manager.bodies;
    manager.acknowledge(first.key, second.key); manager.update(0);
    expect(record).toHaveBeenCalledTimes(2);
  });

  it('ignores the full candidate reset capability when neither run has a provider', () => {
    const manager = own(), scene = new Scene();
    const a = boxMesh({ name: 'Robot' }), b = boxMesh({ name: 'Machine', pos: [5, 0, 0] });
    scene.add(a, b); manager.register(a, 'Robot'); manager.register(b, 'Machine'); manager.update(0);
    b.position.set(0.35, 0.2, 0.1); manager.update(0);
    expect(manager.activePairs).toHaveLength(1);
    const before = manager.activePairs, pairs = manager.pairs;
    new PluginContextImpl({ collisionManager: manager } as never).collisionCandidates.resetForSimulation();
    expect(manager.activePairs).toEqual(before);
    expect(manager.pairs).toBe(pairs);
    expect(manager.isDirty).toBe(false);
  });
});
