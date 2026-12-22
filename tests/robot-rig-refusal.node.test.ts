// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { Object3D } from 'three';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { deriveSerialAxisChain } from '../src/core/engine/rv-robot-rig';

function chain(count: number) {
  const root = new Object3D();
  let parent = root;
  const drives = Array.from({ length: count }, () => {
    const node = new Object3D(); parent.add(node); parent = node;
    const drive = new RVDrive(node); drive.Direction = DriveDirection.RotationZ; drive.initDrive();
    return drive;
  });
  return { root, drives };
}

it.each([0, 1, 2])('reports the found rotary count for %s axes', count => {
  const { root, drives } = chain(count);
  expect(deriveSerialAxisChain(root, drives).failure).toContain(`Found ${count} rotary drive(s)`);
});

it.each([8, 9])('keeps the unsupported-kinematics refusal for a %s-axis chain', count => {
  const { root, drives } = chain(count);
  expect(deriveSerialAxisChain(root, drives).failure).toBe(`kinematics not supported yet: ${Array(count).fill('R').join(',')}`);
});

// A chain of 4+ axes with an unsupported R/P sequence gets the kinematics refusal
// naming the sequence (plan-2306 gate decision R1 #9), not the rotary count.
it('refuses an unsupported mixed six-axis chain with its axis sequence', () => {
  const { root, drives } = chain(6);
  drives[0].Direction = DriveDirection.LinearY;
  expect(deriveSerialAxisChain(root, drives).failure).toBe('kinematics not supported yet: P,R,R,R,R,R');
});
