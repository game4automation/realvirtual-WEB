// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { MuHandViewer } from './rv-hand-move-mu';
import { isReleased } from '../rv-release-gate';
import { isRemoteOwnershipActive } from './rv-slot-authority';

export interface HandMoveRefusal { code: string; reason: string }
export class HandMoveError extends Error {
  constructor(readonly refusal: HandMoveRefusal) { super(refusal.reason); }
}
/** Shared runtime policy for both kinds of hand target. Commissioning has no release gate. */
export function handMoveReadiness(viewer: {
  readonly modes: { readonly activeMode: string | null } | null;
  readonly runtime: { readonly state: string };
}): HandMoveRefusal | null {
  const mode = viewer.modes?.activeMode;
  if (mode !== 'hmi' && mode !== 'commissioning' || !['running', 'paused'].includes(viewer.runtime.state))
    return { code: 'movable-mode', reason: 'Move by hand requires HMI or Commissioning mode with a running or paused simulation' };
  if (mode === 'hmi' && !isReleased('movable.handMove'))
    return { code: 'unavailable', reason: 'Movable hand movement is in development' };
  if (isRemoteOwnershipActive()) return { code: 'movable-remote', reason: 'A remote session owns the simulation' };
  return null;
}

export function muHandReadiness(viewer: MuHandViewer): HandMoveRefusal | null {
  if (!viewer.transportManager) return { code: 'mu-no-transport', reason: 'No transport simulation loaded' };
  const readiness = handMoveReadiness(viewer);
  if (readiness) return readiness;
  if (viewer.simulationKernel?.mode === 'des') return { code: 'mu-des', reason: 'Not available while the DES kernel runs the simulation' };
  if (viewer.transportManager.preplacedActivationBlocked)
    return { code: 'mu-multiuser', reason: 'Not available in a multiuser client session — the server owns the carriers' };
  return null;
}
