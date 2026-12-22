// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-world-matrix.ts — a world matrix from the CURRENT parent chain, without the
 * render loop (plan-2016 sensor parity).
 *
 * The freeze pass (rv-freeze-static.ts) sets `matrixAutoUpdate = false` on the
 * static descendants of a mover — their LOCAL matrix never changes — and leaves
 * the world matrix to `scene.updateMatrixWorld()`, which the render loop calls
 * once per frame and which forces every child of a moved parent. Three's
 * `updateWorldMatrix(true, false)` does NOT: it recomputes a node only when its
 * own `matrixWorldNeedsUpdate` is set, and a node that never composes its local
 * matrix never sets it. A sensor on a moving gripper therefore kept the world
 * pose of the last rendered frame — and with no rendering at all (hidden tab,
 * headless run, several simulation ticks per frame) its ray stood still while the
 * gripper drove away (the blow-moulding line: the loading gripper never saw a tube).
 *
 * {@link refreshWorldMatrix} walks the chain from the root and multiplies every
 * matrix-world-auto-updated node, whatever its flags say — O(depth).
 */

import type { Object3D } from 'three';
import { currentBlockSubstep, currentStepWalked } from './rv-simulation-loop';

/** Recompute `node.matrixWorld` (and its ancestors') from the current local matrices. */
export function refreshWorldMatrix(node: Object3D): void {
  const parent = node.parent;
  if (parent) refreshWorldMatrix(parent);
  if (node.matrixAutoUpdate) node.updateMatrix();
  if (!node.matrixWorldAutoUpdate) return; // frozen static: its world matrix is final
  if (parent) node.matrixWorld.multiplyMatrices(parent.matrixWorld, node.matrix);
  else node.matrixWorld.copy(node.matrix);
  node.matrixWorldNeedsUpdate = false;
}

// ─── Per-substep validity (plan-2330 Phase 3b, finding 7) ─────────────────

/**
 * World matrices inside a BLOCK of fixed steps (one rendered frame, one clock
 * wake-up, one capture frame). The render's `scene.updateMatrixWorld()` (or the
 * worker block's walk) runs once per block, so step 0 of a block sees the matrices
 * of the block start — the historical state every consumer was written against.
 * Steps 1..N run without a walk in between: a node below a mover that the freeze
 * pass made frozen-local (`matrixAutoUpdate = false`) would keep the pose of the
 * block start for the whole block — at 1000 Hz up to 16 steps.
 *
 * {@link updateWorldMatrixForStep} is a drop-in for a consumer's own
 * `node.updateWorldMatrix(true, false)`: identical on step 0 (no change at the
 * default 60 Hz with one step per frame), {@link refreshWorldMatrix} on steps
 * 1..N. {@link refreshWorldMatrixForStep} is for a consumer that reads
 * `matrixWorld` raw (`localToWorld`, `decompose`): nothing on step 0, the
 * refresh on steps 1..N. Both are O(depth), allocation-free.
 *
 * plan-2676 F8 - independent of the frame grouping: the viewer loop walks the scene
 * BEFORE steps 1..N (`SimulationLoop.onStepBoundary`, also the capture block). Such a
 * step then is a step 0 in every respect - the matrices hold the pose of the PREVIOUS
 * fixed step - and both helpers do exactly what they do on step 0. N steps in one frame
 * read what N frames with one step each read. The chain refresh above stays only for a
 * block nobody walks (a bare loop in a test, an embed loop without the hook).
 */
export function updateWorldMatrixForStep(node: Object3D): void {
  if (currentBlockSubstep() > 0 && !currentStepWalked()) refreshWorldMatrix(node);
  else node.updateWorldMatrix(true, false);
}

/** See {@link updateWorldMatrixForStep}: refresh on unwalked steps 1..N, nothing otherwise. */
export function refreshWorldMatrixForStep(node: Object3D): void {
  if (currentBlockSubstep() > 0 && !currentStepWalked()) refreshWorldMatrix(node);
}
