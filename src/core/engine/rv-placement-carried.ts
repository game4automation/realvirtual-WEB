// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2592 K11: node moves the placement transform builder
 * (`core/hmi/placement-transform-op.ts`) computed as a RIGID CO-MOVE — the node
 * moves by the same world delta as EVERY robot/mechanism whose program addresses
 * it. That leaves a point's stored joint values valid, so a transform-commit
 * participant must not solve again for it, and a not-yet-loaded participant does
 * not refuse it. A world-fixed compensation (K10) is NOT marked and goes through
 * the participant's ordinary rules. In memory only: undo, redo and replay never
 * ask participants. Its own module so the startup path does not carry it.
 */

const carried = new WeakSet<object>();
export const markPlacementCarried = (op: object): void => { carried.add(op); };
export const isPlacementCarried = (op: object | null | undefined): boolean => !!op && carried.has(op);
