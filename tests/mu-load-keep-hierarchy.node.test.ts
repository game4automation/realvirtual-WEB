// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D, Vector3 } from 'three';
import { RVGrip } from '../src/core/engine/rv-grip';
import type { RVMovingUnit } from '../src/core/engine/rv-mu';
import { holdMU } from '../src/core/engine/rv-mu-hold';
import { forEachInLoadTree, loadMu, unloadMu } from '../src/core/engine/rv-mu-load';
import { capturePreplacedState } from '../src/core/engine/rv-preplaced-state';
import {
  PALLET, PART, classifiedScene, muNode, muOf, worldPos, worldPose,
} from './_mu-preplaced-fixture';

/** Logical stack whose cartons are authored as siblings under Pallet/Cartons. */
function stackedPallet(levels = 2) {
  const root = new Object3D();
  root.position.set(1, 0.2, -0.5);
  root.rotation.y = 0.35;
  const palletNode = muNode('Pallet', PALLET);
  const otherNode = muNode('OtherPallet', PALLET, [3, 0, 0]);
  root.add(palletNode, otherNode);
  const cartons = new Object3D(); cartons.name = 'Cartons';
  cartons.position.set(0.02, 0, -0.01);
  cartons.rotation.y = -0.2;
  palletNode.add(cartons);
  const nodes = Array.from({ length: levels }, (_, i) => {
    const node = muNode(`Carton_${i}`, PART, [0, PALLET[1] + i * PART[1], 0]);
    node.rotation.y = 0.1 * (i + 1);
    cartons.add(node);
    return node;
  });
  const { scene, tm } = classifiedScene(root);
  const pallet = muOf(tm, palletNode);
  const other = muOf(tm, otherNode);
  const stack = nodes.map((node) => muOf(tm, node));
  const before = nodes.map(worldPose);
  tm.activatePreplaced();
  return { scene, tm, pallet, other, cartons, stack, before };
}

function expectPose(node: Object3D, before: ReturnType<typeof worldPose>): void {
  const after = worldPose(node);
  expect(after.pos.distanceTo(before.pos)).toBeLessThan(1e-9);
  expect(Math.abs(after.quat.dot(before.quat))).toBeCloseTo(1, 10);
}

function expectMoved(node: Object3D, before: Vector3, delta: Vector3): void {
  expect(worldPos(node).distanceTo(before.clone().add(delta))).toBeLessThan(1e-9);
}

describe('MU loads keep the template hierarchy (plan-2714 P1)', () => {
  it('keeps both stack levels under Cartons and moves them with the pallet', () => {
    const { tm, pallet, other, cartons, stack, before } = stackedPallet();
    const [lower, upper] = stack;
    expect(lower.loadedOn).toBe(pallet);
    expect(upper.loadedOn).toBe(lower);
    expect(pallet.loadedMus).toEqual([lower]);
    expect(lower.loadedMus).toEqual([upper]);
    expect(tm.mus).toEqual([pallet, other]);
    for (let i = 0; i < stack.length; i++) {
      expect(stack[i].node.parent).toBe(cartons);
      expectPose(stack[i].node, before[i]);
    }
    const delta = new Vector3(0.6, 0.3, -0.2);
    pallet.node.position.add(delta);
    // The pallet's parent is rotated; compare its actual world displacement.
    const worldDelta = delta.clone().applyQuaternion(pallet.node.parent!.quaternion);
    for (let i = 0; i < stack.length; i++) expectMoved(stack[i].node, before[i].pos, worldDelta);
  });

  it.each([false, true])('unloading gathers all logical levels, with host=%s', (withHost) => {
    const { tm, scene, pallet, stack, before } = stackedPallet(3);
    const [lower, upper, top] = stack;
    unloadMu(lower, withHost ? tm : undefined);
    expect(lower.loadedOn).toBeNull();
    expect(pallet.loadedMus).toEqual([]);
    expect(upper.loadedOn).toBe(lower);
    expect(top.loadedOn).toBe(upper);
    expect(upper.node.parent).toBe(lower.node);
    expect(top.node.parent).toBe(lower.node);
    for (let i = 0; i < stack.length; i++) expectPose(stack[i].node, before[i]);
    if (withHost) {
      expect(tm.hasMU(lower)).toBe(true);
      expect(tm.hasMU(upper)).toBe(false);
      expect(tm.hasMU(top)).toBe(false);
    }
    scene.attach(lower.node);
    const delta = new Vector3(0.4, 0.2, -0.3);
    lower.node.position.add(delta);
    for (let i = 0; i < stack.length; i++) expectMoved(stack[i].node, before[i].pos, delta);
  });

  it.each(['zone', 'user'] as const)('holding the lower carton by %s takes its load along', (owner) => {
    const { tm, scene, pallet, stack, before } = stackedPallet();
    const [lower, upper] = stack;
    const holder = new Object3D();
    holder.position.set(-1, 2, 0.5);
    holder.rotation.set(0.2, -0.4, 0.1);
    scene.add(holder);
    holdMU(lower, holder, owner, { loadHost: tm });
    expect(lower.node.parent).toBe(holder);
    expect(lower.heldBy).toBe(owner);
    expect(lower.loadedOn).toBeNull();
    expect(pallet.loadedMus).toEqual([]);
    expect(upper.loadedOn).toBe(lower);
    expect(upper.node.parent).toBe(lower.node);
    for (let i = 0; i < stack.length; i++) expectPose(stack[i].node, before[i]);
    const delta = new Vector3(0.7, 0.3, -0.4);
    holder.position.add(delta);
    for (let i = 0; i < stack.length; i++) expectMoved(stack[i].node, before[i].pos, delta);
  });

  it('picks the lower carton through RVGrip and moves the upper carton with it', () => {
    const { tm, scene, stack, before } = stackedPallet();
    const [lower, upper] = stack;
    const gripNode = new Object3D();
    gripNode.position.copy(worldPos(lower.node));
    gripNode.position.y += PART[1] / 2;
    gripNode.rotation.y = -0.6;
    scene.add(gripNode);
    const grip = new RVGrip(gripNode);
    grip.GripRange = 1;
    grip.allMUs = () => tm.mus;
    grip.loadHost = tm;
    grip.pick();
    expect(grip.grippedMUs).toEqual([lower]);
    expect(lower.node.parent).toBe(gripNode);
    expect(lower.loadedOn).toBeNull();
    expect(upper.node.parent).toBe(lower.node);
    expect(upper.loadedOn).toBe(lower);
    expect(tm.hasMU(lower)).toBe(true);
    expect(tm.hasMU(upper)).toBe(false);
    for (let i = 0; i < stack.length; i++) expectPose(stack[i].node, before[i]);
    const delta = new Vector3(0.8, 0.5, 0.2);
    gripNode.position.add(delta);
    for (let i = 0; i < stack.length; i++) expectMoved(stack[i].node, before[i].pos, delta);
  });

  it('takes logical loads along when the loaded lower carton changes pallets directly', () => {
    const { tm, pallet, other, stack, before } = stackedPallet();
    const [lower, upper] = stack;
    expect(loadMu(lower, other, tm)).toBe(true);
    expect(lower.loadedOn).toBe(other);
    expect(pallet.loadedMus).toEqual([]);
    expect(other.loadedMus).toEqual([lower]);
    expect(lower.loadedMus).toEqual([upper]);
    expect(upper.loadedOn).toBe(lower);
    expect(lower.node.parent).toBe(other.node);
    expect(upper.node.parent).toBe(lower.node);
    expect(tm.hasMU(lower)).toBe(false);
    expect(tm.hasMU(upper)).toBe(false);
    for (let i = 0; i < stack.length; i++) expectPose(stack[i].node, before[i]);
    const delta = new Vector3(0.7, 0.4, -0.3);
    other.node.parent!.updateWorldMatrix(true, false);
    const worldDelta = delta.clone().applyQuaternion(other.node.parent!.quaternion);
    other.node.position.add(delta);
    for (let i = 0; i < stack.length; i++) expectMoved(stack[i].node, before[i].pos, worldDelta);
  });

  it('leaves the hierarchy intact for the same carrier and for a refused cycle', () => {
    const { tm, pallet, cartons, stack } = stackedPallet();
    const [lower, upper] = stack;
    expect(loadMu(lower, pallet, tm)).toBe(true);
    expect(loadMu(lower, upper, tm)).toBe(false);
    expect(lower.node.parent).toBe(cartons);
    expect(upper.node.parent).toBe(cartons);
    expect(lower.loadedOn).toBe(pallet);
    expect(upper.loadedOn).toBe(lower);
  });

  it('keeps the existing parent of a load already below the departing MU', () => {
    const { tm, scene, stack, before } = stackedPallet();
    const [lower, upper] = stack;
    const nested = new Object3D(); lower.node.add(nested);
    nested.attach(upper.node);
    holdMU(lower, scene, 'zone', { loadHost: tm });
    expect(upper.node.parent).toBe(nested);
    expectPose(upper.node, before[1]);
  });

  it.each(['hold', 'transfer'] as const)('restores template parents and load links after %s via rv-preplaced-state', (action) => {
    const { tm, scene, pallet, other, cartons, stack, before } = stackedPallet();
    const [lower, upper] = stack;
    const restore = capturePreplacedState(tm);
    if (action === 'hold') {
      const holder = new Object3D(); scene.add(holder);
      holdMU(lower, holder, 'zone', { loadHost: tm });
      holder.position.set(1, 2, 3);
    } else {
      expect(loadMu(lower, other, tm)).toBe(true);
      other.node.position.x += 2;
    }
    expect(upper.node.parent).toBe(lower.node);
    expect(worldPos(upper.node).distanceTo(before[1].pos)).toBeGreaterThan(1);
    restore();
    restore(); // Restoring twice must not duplicate load links.
    for (let i = 0; i < stack.length; i++) {
      expect(stack[i].node.parent).toBe(cartons);
      expectPose(stack[i].node, before[i]);
    }
    expect(lower.loadedOn).toBe(pallet);
    expect(upper.loadedOn).toBe(lower);
    expect(pallet.loadedMus).toEqual([lower]);
    expect(lower.loadedMus).toEqual([upper]);
    expect(other.loadedMus).toEqual([]);
    expect(lower.heldBy).toBeNull();
    expect(lower.parentBeforeGrip).toBeNull();
    expect(tm.hasMU(lower)).toBe(false);
    expect(tm.hasMU(upper)).toBe(false);
    const tree: RVMovingUnit[] = [];
    forEachInLoadTree(pallet, (mu) => tree.push(mu));
    expect(tree).toEqual([lower, upper]);
  });
});
