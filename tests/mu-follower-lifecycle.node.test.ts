// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Quaternion, Vector3 } from 'three';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { RVSource } from '../src/core/engine/rv-source';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { muApplierFixture } from './helpers/mu-applier-fixture';
import type { MuState } from '../src/core/multiuser/rv-mu-protocol';

beforeEach(() => { _resetFollowerBootForTests(true); });
const fixtures: ReturnType<typeof muApplierFixture>[] = [];
afterEach(() => { for (const f of fixtures.splice(0)) f.dispose(); resetSlotAuthority(); _resetFollowerBootForTests(null); });
function fixture(options: Parameters<typeof muApplierFixture>[0] = {}) {
  const f = muApplierFixture(options); fixtures.push(f);
  const node = new Object3D(); node.name = 'SameName'; f.root.add(node);
  const source = new RVSource(node);
  const template = new Mesh(new BoxGeometry(.2, .3, .4), new MeshBasicMaterial());
  setNodeId(template, 'template');
  const child = new Object3D(); setNodeId(child, 'child'); template.add(child);
  source.muTemplate = template; source.spawnParent = f.root;
  f.tm.sources.push(source); f.addresses.set('left#source', node);
  return Object.assign(f, { source, template });
}
const state = (k = 1): MuState => ({ k, src: 'left#source', pos: [1, 2, 3], rot: [0, 0, 0, 1] });
function count(root: Object3D) { let n = 0; root.traverse(() => n++); return n; }

describe('renderer-free follower MU lifecycle', () => {
  it('spawns idempotently via reliable and latest paths, strips subtree identity and cleans up while paused', async () => {
    const f = fixture(), baseline = count(f.root);
    f.mode.enter(); await f.apply(f.sender.snapshot());
    await f.apply(f.sender.muLifecycle({ spawned: [state()] }));
    const first = f.tm.mus[0] as RVMovingUnit;
    expect(f.tm.hasMU(first)).toBe(true);
    first.node.traverse(node => expect(identityIdOf(node)).toBeNull());
    expect(identityIdOf(f.template)).toBe('template');
    await f.apply(f.sender.muSync({ mus: [state()] }));
    expect(f.tm.mus).toEqual([first]); expect(f.tm.totalSpawned).toBe(1);
    await f.apply(f.sender.muSync({ mus: [] }));
    expect(first.markedForRemoval).toBe(false); expect(first.node.parent).toBe(f.root);
    expect(f.tm.mus).toEqual([first]);
    await f.apply(f.sender.muLifecycle({ removed: [1] }));
    expect(first.markedForRemoval).toBe(true); expect(first.node.parent).toBeNull();
    expect(f.tm.hasMU(first)).toBe(false); expect(count(f.root)).toBe(baseline);
    await f.apply(f.sender.muSync({ mus: [state(2)] }));
    const second = f.tm.mus[0];
    await f.apply(f.sender.muLifecycle({ removed: [2] }));
    expect(second.markedForRemoval).toBe(true); expect(f.tm.mus).toHaveLength(0);
    await f.apply(f.sender.snapshot({ mus: [state(3)] }));
    f.mode.clearModel();
    expect(f.tm.mus).toHaveLength(0); expect(count(f.root)).toBe(baseline);
  });

  it('converts world metres under a scaled/rotated spawn parent and uses local grip poses immediately', async () => {
    const f = fixture(); f.root.scale.setScalar(.001); f.root.rotation.y = .5;
    f.root.position.set(7, 1, 2);
    const grip = new Object3D(); grip.position.set(20, 0, 0); f.root.add(grip); f.addresses.set('#grip', grip);
    f.mode.enter(); await f.apply(f.sender.snapshot({ mus: [state()] }));
    const mu = f.tm.mus[0] as RVMovingUnit;
    expect(mu.getWorldPosition(new Vector3()).distanceTo(new Vector3(1, 2, 3))).toBeLessThan(1e-9);
    expect(mu.node.getWorldQuaternion(new Quaternion()).angleTo(new Quaternion())).toBeLessThan(1e-7);
    await f.apply(f.sender.muSync({ mus: [{ ...state(), parent: '#grip', pos: [.1, .2, .3] }] }));
    expect(mu.node.parent).toBe(grip); expect(mu.getPosition().toArray()).toEqual([.1, .2, .3]);
    await f.apply(f.sender.muSync({ mus: [{ ...state(), pos: [4, 5, 6] }] }));
    expect(mu.node.parent).toBe(f.root);
    expect(mu.getWorldPosition(new Vector3()).distanceTo(new Vector3(4, 5, 6))).toBeLessThan(1e-9);
  });

  it('interpolates the mu stream independently and never blends across a grip transition', async () => {
    const f = fixture({ options: { interpDelayMs: 50 } });
    f.mode.enter(); await f.apply(f.sender.snapshot({ mus: [{ ...state(), pos: [0, 0, 0] }] }));
    f.frame(1100); f.sender.simTime = .1;
    await f.apply(f.sender.muSync({ mus: [{ ...state(), pos: [10, 0, 0], rot: [0, 1, 0, 0] }] }));
    const mu = f.tm.mus[0] as RVMovingUnit;
    expect(mu.node.position.x).toBeCloseTo(5);
    expect(mu.node.quaternion.angleTo(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2))).toBeLessThan(1e-6);
    const grip = new Object3D(); f.root.add(grip); f.addresses.set('#grip', grip);
    f.frame(1200); f.sender.simTime = .2;
    await f.apply(f.sender.muSync({ mus: [{ ...state(), parent: '#grip', pos: [.1, .2, .3] }] }));
    expect(mu.node.parent).toBe(grip); expect(mu.node.position.toArray()).toEqual([.1, .2, .3]);
  });

  it('applies preplaced presence and poses without disturbing load relationships', async () => {
    const f = fixture();
    const parent = new Object3D(); f.root.add(parent);
    const node = new Object3D(); node.position.set(3, 4, 5); parent.add(node);
    const mu = new RVMovingUnit(node, '', new Vector3(.1, .1, .1));
    mu.preplaced = true;
    mu.snapshot = { parent, position: node.position.clone(), quaternion: node.quaternion.clone(), scale: node.scale.clone(), visible: true };
    f.tm.registerPreplaced(mu, f.root);
    node.position.set(8, 9, 10); node.visible = false;
    node.updateMatrix(); node.updateWorldMatrix(true, true);
    node.matrixAutoUpdate = node.matrixWorldAutoUpdate = false;
    const loadNode = new Object3D(); parent.add(loadNode);
    const load = new RVMovingUnit(loadNode, '', new Vector3(.01, .01, .01)); load.preplaced = true;
    load.snapshot = { parent, position: loadNode.position.clone(), quaternion: loadNode.quaternion.clone(), scale: loadNode.scale.clone(), visible: true };
    f.tm.registerPreplaced(load, f.root);
    mu.node.add(loadNode); mu.loadedMus.push(load); load.loadedOn = mu;
    f.addresses.set('#preplaced', node);
    f.mode.enter();
    await f.apply(f.sender.snapshot({ preplaced: [{ a: '#preplaced', present: true, pos: [1, 2, 3], rot: [0, 0, 0, 1] }] }));
    expect(node.visible).toBe(true); expect(node.position.toArray()).toEqual([1, 2, 3]);
    await f.apply(f.sender.muLifecycle({ preplacedRemoved: ['#preplaced'] }));
    expect(node.visible).toBe(false); expect(mu.markedForRemoval).toBe(false);
    await f.apply(f.sender.muLifecycle({ preplacedRestored: ['#preplaced'] }));
    await f.apply(f.sender.muSync({ mus: [], preplaced: [{ a: '#preplaced', pos: [5, 6, 7], rot: [0, 0, 0, 1] }] }));
    expect(node.visible).toBe(true); expect(node.position.toArray()).toEqual([5, 6, 7]);
    await f.apply(f.sender.snapshot({ mus: [state()], preplaced: [{ a: '#preplaced', present: false }] }));
    expect(node.visible).toBe(false);
    expect(load.loadedOn).toBe(mu); expect(mu.loadedMus).toEqual([load]); expect(loadNode.parent).toBe(node);
    expect(f.tm.hasMU(mu)).toBe(false); expect(f.tm.hasMU(load)).toBe(false);
  });

  it('cleans clones on model clear and dispose without leaking across snapshots', async () => {
    const f = fixture(), baseline = count(f.root);
    f.mode.enter(); await f.apply(f.sender.snapshot({ mus: [state()] }));
    f.mode.clearModel();
    expect(f.mode.active).toBe(true); expect(count(f.root)).toBe(baseline);
    f.mode.reassert(); await f.apply(f.sender.snapshot({ mus: [state(2)] }));
    expect(f.tm.mus).toHaveLength(1);
    f.applier.dispose();
    expect(count(f.root)).toBe(baseline); expect(f.tm.mus).toHaveLength(0);
    expect(f.mode.active).toBe(true);
  });

  it('keeps same-named source occurrences distinct and reports unknown source/grip/preplaced addresses once', async () => {
    const onProblem = vi.fn(), f = fixture({ options: { onProblem } });
    const other = new Object3D(); other.name = f.source.node.name; f.root.add(other);
    const source = new RVSource(other); source.muTemplate = f.template; source.spawnParent = f.root;
    f.tm.sources.push(source); f.addresses.set('right#source', other);
    f.mode.enter(); await f.apply(f.sender.snapshot({ mus: [state(), { ...state(2), src: 'right#source' }] }));
    expect(f.tm.mus).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      await f.apply(f.sender.muSync({ mus: [{ ...state(), parent: '#missing-grip' }, { ...state(3), src: '#missing-source' }],
        preplaced: [{ a: '#missing-mu', pos: [0, 0, 0], rot: [0, 0, 0, 1] }] }));
    }
    expect(f.tm.mus).toHaveLength(2);
    expect(onProblem.mock.calls.map(([p]) => p.detail).sort()).toEqual([
      'Address: #missing-grip', 'Address: #missing-mu', 'Address: #missing-source',
    ]);
  });

  it('skips every MU mutation in DES, including lifecycle and snapshots', async () => {
    const f = fixture(); f.host.simulationKernel.mode = 'des'; f.mode.enter();
    const baseline = count(f.root);
    await f.apply(f.sender.snapshot({ mus: [state()] }));
    await f.apply(f.sender.muLifecycle({ spawned: [state(2)] }));
    await f.apply(f.sender.muSync({ mus: [state(3)] }));
    expect(f.tm.mus).toHaveLength(0); expect(count(f.root)).toBe(baseline);
  });
});
