// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { Group } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { ParametricEditStore, parametricStoreFor } from '../src/core/editor/rv-parametric-edit-store';

const stale = () => ({ status: 'superseded' });
describe('parametric target commit order', () => {
  it('merges L then B and discards the obsolete calculation', async () => {
    const store = new ParametricEditStore({ L: 100, B: 100 });
    let release!: () => void;
    const committed: unknown[] = [];
    const first = store.request({ L: 200 }, () => true, async (values, current) => {
      await new Promise<void>((resolve) => { release = resolve; });
      if (current()) committed.push(values);
      return { status: current() ? 'applied' : 'superseded' };
    }, stale);
    await Promise.resolve();
    const second = store.request({ B: 300 }, () => true, async (values) => {
      committed.push(values); return { status: 'applied' };
    }, stale);
    release();
    await Promise.all([first, second]);
    expect(committed).toEqual([{ L: 200, B: 300 }]);
    expect(store.getSnapshot()).toMatchObject({ busy: false, sceneValues: { L: 200, B: 300 } });
  });
  it.each(['applied', 'failed'])('notifies pending subscribers on %s', async (status) => {
    const store = new ParametricEditStore({ L: 100 });
    const snapshots: boolean[] = [];
    const unsubscribe = store.subscribe(() => snapshots.push(store.getSnapshot().pending));
    await store.request({ L: 200 }, () => true, async () => ({ status: 'deferred' }), stale);
    expect(store.getSnapshot().pending).toBe(true);
    store.settle({ status }, { L: 200 });
    expect(snapshots.at(-1)).toBe(false);
    expect(store.getSnapshot().error !== null).toBe(status === 'failed');
    unsubscribe();
  });
  it('cancels a calculation on document change', async () => {
    const store = new ParametricEditStore({});
    let valid = true;
    let release!: () => void;
    let commits = 0;
    const work = store.request({ L: 200 }, () => valid, async (_values, current) => {
      await new Promise<void>((resolve) => { release = resolve; });
      if (current()) commits++;
      return { status: current() ? 'applied' : 'superseded' };
    }, stale);
    await Promise.resolve();
    valid = false;
    release();
    await work;
    expect(commits).toBe(0);
    expect(store.getSnapshot()).toMatchObject({ pending: false, busy: false });
  });
});

it('publishes build statistics for the Advanced disclosure', () => {
  const store = new ParametricEditStore({ L: 100 });
  store.settle({ status: 'applied', cacheHit: true, stats: { instances: 2, meshes: 3, vertices: 24, elapsedMs: 5 } }, { L: 200 });
  expect(store.getSnapshot().buildInfo).toBe('Cache hit. 2 instances, 3 meshes, 24 vertices, 5 ms');
});

describe('parametric store identity', () => {
  const node = (id: string) => {
    const family = new Group();
    family.name = 'Family';
    setNodeId(family, id);
    return family;
  };
  it('shares an unregistered asset node across rename and replacement by identity', () => {
    const viewer = { currentModelRoot: new Group(), registry: { getAddressForNode: () => null } } as unknown as RVViewer;
    const doc = {};
    const family = node('family-1');
    const store = parametricStoreFor(viewer, family, doc);
    family.name = 'Renamed';
    expect(parametricStoreFor(viewer, family, doc)).toBe(store);
    expect(parametricStoreFor(viewer, node('family-1'), doc)).toBe(store);
    expect(parametricStoreFor(viewer, node('family-2'), doc)).not.toBe(store);
    expect(parametricStoreFor(viewer, family, {})).not.toBe(store);
    Object.assign(viewer, { currentModelRoot: new Group() });
    expect(parametricStoreFor(viewer, family, doc)).not.toBe(store);
  });
  it('isolates placements carrying the same node identity', () => {
    const first = node('shared-family');
    const second = node('shared-family');
    const viewer = { currentModelRoot: new Group(), registry: {
      getAddressForNode: (target: unknown) => target === first ? 'p1#shared-family' : 'p2#shared-family',
    } } as unknown as RVViewer;
    const doc = {};
    expect(parametricStoreFor(viewer, first, doc)).not.toBe(parametricStoreFor(viewer, second, doc));
  });
});

it('uses the node identity when the registry is absent', () => {
  const family = new Group();
  setNodeId(family, 'family-without-registry');
  const viewer = { currentModelRoot: new Group(), registry: null } as unknown as RVViewer;
  const doc = {};
  expect(parametricStoreFor(viewer, family, doc)).toBe(parametricStoreFor(viewer, family, doc));
  expect(() => parametricStoreFor(viewer, new Group(), doc)).toThrow('The parametric family has no node identity');
});
