// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * DES Storage locations (high-bay warehouse, 2026-11-20): a stored MU is a
 * plain MU set down at its storage location, and leaves it again through the
 * normal transfer. Animated (visual present) and FastForward (headless visual,
 * pose cache for the later materialisation) both land on the slot.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { Object3D, Scene, Vector3 } from 'three';
import { runnerFixture } from './runner-fixture';
import { resetDESMUCounter } from '@rv/plugins/des/rv-des-mu';
import type { DESMU } from '@rv/plugins/des/rv-des-mu';
import type { DESComponent } from '@rv/plugins/des/rv-des-component';

function createNode(name: string, x = 0, y = 0, z = 0): Object3D {
  const node = new Object3D();
  node.name = name;
  node.position.set(x, y, z);
  return node;
}

/** A visual that records the last world position written to it. */
function fakeVisual(): { setPosition(v: Vector3): void; last: Vector3 | null; isInstanced: false } {
  return { last: null, isInstanced: false, setPosition(v: Vector3) { this.last = v.clone(); } };
}

function makeMU(id: number, visual: unknown): DESMU {
  return {
    id, generation: 0, customId: `MU-${id}`, priority: 0, visual: visual as DESMU['visual'],
    currentComponent: null, nextComponent: null, route: [], routeStep: 0,
    entryTime: 0, plannedExitTime: -1, creationTime: 0, totalTimeInSystem: 0,
    isBlocked: false, isInTransit: false, isProcessing: false,
    isLoaded: false, loadedOn: null, loadedOnNode: null,
    childMUs: [], parentMU: null,
    prop: {}, componentsVisited: 0, blockedCount: 0,
    totalBlockedTime: 0, totalProcessingTime: 0, totalTransitTime: 0,
  };
}

/** Storage at (1,0,0) with a 2 x 2 grid: pitch 1000 x 800 mm, slot origin on the beam top (80 mm). */
function build(extra: Record<string, unknown> = {}) {
  const scene = new Scene();
  const storageNode = createNode('Storage', 1, 0, 0);
  const sinkNode = createNode('Sink', 5, 0, 0);
  scene.add(storageNode, sinkNode);
  storageNode.userData.realvirtual = { Storage: {
    Strategy: 'FIFO', MaxCapacity: 10,
    SlotColumns: 2, SlotLevels: 2, SlotPitchX: 1000, SlotPitchY: 800, SlotOriginY: 80,
    ...extra,
  } };
  sinkNode.userData.realvirtual = { Sink: {} };
  const { runner, components } = runnerFixture(scene);
  const manager = runner.getManager();
  const storage = components.find(c => c.node === storageNode)! as DESComponent;
  const sink = components.find(c => c.node === sinkNode)! as DESComponent;
  runner.start([], { root: scene });
  return { runner, manager, storage, sink };
}

// Unity convention: +X in the field is -X in the glTF scene (unityPositionToGltf).
const SLOT = [
  new Vector3(1, 0.08, 0),     // column 0, level 0
  new Vector3(0, 0.08, 0),     // column 1, level 0
  new Vector3(1, 0.88, 0),     // column 0, level 1
];

describe('DES Storage locations', () => {
  beforeEach(() => resetDESMUCounter());

  it('sets each stored MU down at the lowest free location (animated: the visual moves)', () => {
    const { manager, storage } = build();
    const visuals = [fakeVisual(), fakeVisual(), fakeVisual()];
    visuals.forEach((v, i) => {
      const mu = makeMU(i, v);
      manager.registerMU(mu);
      expect(storage.acceptMU(mu)).toBe(true);
    });
    visuals.forEach((v, i) => {
      expect(v.last, `MU ${i}`).not.toBeNull();
      expect(v.last!.distanceTo(SLOT[i]), `MU ${i} at slot ${i}`).toBeLessThan(1e-9);
    });
  });

  // DES high-bay run (20.11.): parts arrive at the END of the upstream conveyor's transit
  // tween; that tween is still written once more (its end value) in the next frame.
  it('a stored MU stays in its slot when the upstream transit tween ends at the moment of acceptance', () => {
    const { runner, manager, storage } = build();
    const tweens = (runner as unknown as { tweens: {
      addPosition(target: unknown, from: Vector3, to: Vector3, t0: number, duration: number, muId: number): unknown;
      onRender(simNow: number, subMode: 'animated' | 'fastforward'): boolean;
    } }).tweens;
    const visual = fakeVisual();
    const mu = makeMU(0, visual);
    manager.registerMU(mu);
    const now = manager.currentTime;
    const conveyorExit = new Vector3(1, 0, 2);
    tweens.addPosition(visual, new Vector3(1, 0, 6), conveyorExit, now - 4, 4, mu.id);  // ends exactly now
    expect(storage.acceptMU(mu)).toBe(true);
    tweens.onRender(now, 'animated');
    expect(visual.last!.distanceTo(SLOT[0]), 'the slot, not the conveyor exit').toBeLessThan(1e-9);
    // and later frames leave it there
    manager.processAnimated(0.5);
    tweens.onRender(manager.currentTime, 'animated');
    expect(visual.last!.distanceTo(SLOT[0])).toBeLessThan(1e-9);
  });

  it('FastForward: a headless MU carries the slot pose for its later materialisation', () => {
    const { manager, storage } = build();
    const mu = makeMU(0, null);
    manager.registerMU(mu);
    storage.acceptMU(mu);
    expect(mu.prop.__storageSlot).toBe(0);
    expect(mu.restoredPosition).toEqual([SLOT[0].x, SLOT[0].y, SLOT[0].z]);
  });

  it('retrieval takes the MU out of its location and frees it for the next one', () => {
    const { manager, storage, sink } = build();
    const first = makeMU(0, null);
    const second = makeMU(1, null);
    for (const mu of [first, second]) { manager.registerMU(mu); storage.acceptMU(mu); }
    expect(second.prop.__storageSlot).toBe(1);

    storage.nextComponents = [sink];
    sink.previousComponents = [storage];
    storage.onDownstreamReady(sink);

    expect(storage.currentLoad).toBe(0);
    for (const mu of [first, second]) {
      expect(mu.prop.__storageSlot).toBeUndefined();
      expect(mu.restoredPosition).toBeUndefined();
    }

    storage.nextComponents = [];
    const third = makeMU(2, fakeVisual());
    manager.registerMU(third);
    storage.acceptMU(third);
    expect(third.prop.__storageSlot).toBe(0);
  });

  it('an MU the successor takes at once never visits a location', () => {
    const { manager, storage, sink } = build();
    storage.nextComponents = [sink];
    sink.previousComponents = [storage];
    const visual = fakeVisual();
    const mu = makeMU(0, visual);
    manager.registerMU(mu);
    storage.acceptMU(mu);
    expect(visual.last).toBeNull();
    expect(mu.prop.__storageSlot).toBeUndefined();
  });

  it('without SlotColumns the Storage keeps today\'s behaviour (no location, no pose cache)', () => {
    const { manager, storage } = build({ SlotColumns: 0 });
    const visual = fakeVisual();
    const mu = makeMU(0, visual);
    manager.registerMU(mu);
    storage.acceptMU(mu);
    expect(visual.last).toBeNull();
    expect(mu.restoredPosition).toBeUndefined();
  });
});
