// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVDrive } from './rv-drive';

export type AxisOwner = object | string | number | symbol;

export interface AxisOwnershipParticipant {
  readonly label: string;
  /** Manual-command refusal while active; providing it does not claim any axes. */
  readonly activeRefusal?: string;
  /** Planner identity for executor exemptions. */
  readonly owner?: object;
  readonly drives: readonly RVDrive[];
  isActive(): boolean;
  pause(owner: AxisOwner): void;
  resume(): void;
}

export class AxisOwnershipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AxisOwnershipError';
  }
}

const claims = new Map<RVDrive, AxisOwner>();
const byOwner = new Map<AxisOwner, Set<RVDrive>>();
const participants = new Set<AxisOwnershipParticipant>();
const claimYields = new Map<AxisOwner, () => void>();
const listeners = new Set<() => void>();

/** Observes settled claim/release operations, including repeated claims, never ticks.
 * Consumers compare derived snapshots; unsubscribe on teardown. */
export function subscribeAxisOwnership(fn: () => void) {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
function notify(): void {
  listeners.forEach(fn => { try { fn(); } catch { /* Observers must not interrupt axis handover. */ } });
}

/** An ephemeral preview may opt into synchronous restoration BEFORE another
 * owner takes its axes. Normal runtime claims remain exclusive and atomic. */
export function registerAxisClaimYield(owner: AxisOwner, restoreAndRelease: () => void): () => void {
  claimYields.set(owner, restoreAndRelease);
  return () => { if (claimYields.get(owner) === restoreAndRelease) claimYields.delete(owner); };
}
/**
 * Visit each registered participant once, in registration order, via the Set's own live `forEach`
 * (read-only and allocation-free: the visitor is the `this` of a module-level adapter, so no closure or
 * iterator is created and the Set is never passed on).
 * A participant registered when it is reached is visited; one removed before it is reached is
 * not; removing the current one does not skip the next. The callback gets the participant only.
 */
function callVisitor(this: (participant: AxisOwnershipParticipant) => void, participant: AxisOwnershipParticipant): void { this(participant); }
export function forEachAxisOwnershipParticipant(visit: (participant: AxisOwnershipParticipant) => void): void {
  participants.forEach(callVisitor, visit);
}

function driveLabel(drive: RVDrive): string {
  return drive.name || drive.node.name || '(unnamed drive)';
}

function ownerLabel(owner: AxisOwner): string {
  if (typeof owner === 'string' || typeof owner === 'number') return String(owner);
  if (typeof owner === 'symbol') return owner.description ?? owner.toString();
  const named = owner as { label?: unknown; id?: unknown; name?: unknown; type?: unknown };
  return String(named.label ?? named.id ?? named.name ?? named.type ?? owner.constructor?.name ?? 'object');
}

/** Display the current holder using its descriptive label before its identity. */
export function axisOwnerLabel(drive: RVDrive): string | null {
  const owner = axisOwner(drive);
  return owner === null ? null : ownerLabel(owner);
}

function participantClaim(participant: AxisOwnershipParticipant): AxisOwner | null {
  for (const drive of participant.drives) {
    const owner = claims.get(drive);
    if (owner !== undefined) return owner;
  }
  return null;
}

/** Register an IK path (or another axis controller) for immediate pause/resume. */
export function registerAxisOwnershipParticipant(
  participant: AxisOwnershipParticipant,
): () => void {
  participants.add(participant);
  const owner = participantClaim(participant);
  if (owner !== null) participant.pause(owner);
  return () => { participants.delete(participant); };
}

/**
 * Every drive a registered participant moves — i.e. every axis a PATH PLANNER
 * commands (`IKPath`, `KinematicMechanism`, `MechanismPath`), claimed or not.
 *
 * plan-673 Phase 4 reads it for the axis-role audit: a `DynamicAxis` with
 * `SetpointSource: 'policy'` claims, a claim pauses every participant, and a
 * claim on an axis a planner commands would therefore switch off the very path
 * that is supposed to keep running. Taking the set from here keeps the audit
 * free of an import of the IK layer, and it covers every participant kind
 * instead of just the one the auditor happened to think of.
 */
export function plannerCommandedAxes(): Set<RVDrive> {
  const out = new Set<RVDrive>();
  for (const participant of participants) {
    for (const drive of participant.drives) out.add(drive);
  }
  return out;
}

/**
 * Atomically claim all axes. Validation completes before any drive is stopped,
 * so a competing second claimer cannot partially seize a robot.
 */
export function claimAxes(drives: readonly RVDrive[], owner: AxisOwner): void {
  const unique = [...new Set(drives)];
  const conflicts = unique
    .filter((drive) => {
      const current = claims.get(drive);
      return current !== undefined && current !== owner && !claimYields.has(current);
    })
    .sort((a, b) => driveLabel(a).localeCompare(driveLabel(b)));
  if (conflicts.length > 0) {
    const drive = conflicts[0];
    throw new AxisOwnershipError(
      `Axis '${driveLabel(drive)}' is already claimed by '${axisOwnerLabel(drive)}'; `
      + `claim by '${ownerLabel(owner)}' rejected`,
    );
  }

  // All hard conflicts passed before the first preview is disturbed. A preview
  // releases its WHOLE rig here, including an external axis, before any new write.
  for (const drive of unique) {
    const current = claims.get(drive);
    if (current !== undefined && current !== owner) {
      claimYields.get(current)?.();
    }
  }
  // Release callbacks can resume participants; validate the whole set again
  // before installing any claim, including axes checked earlier in the loop.
  for (const drive of unique) {
    const current = claims.get(drive);
    if (current !== undefined && current !== owner) {
      throw new AxisOwnershipError(`Axis '${driveLabel(drive)}' did not yield its preview claim`);
    }
  }

  let owned = byOwner.get(owner);
  if (!owned) {
    owned = new Set<RVDrive>();
    byOwner.set(owner, owned);
  }
  for (const drive of unique) {
    if (claims.get(drive) === owner) continue;
    drive.stop();
    drive.positionOverwrite = true;
    claims.set(drive, owner);
    owned.add(drive);
  }
  for (const participant of participants) {
    const controllingOwner = participantClaim(participant);
    if (controllingOwner !== null) participant.pause(controllingOwner);
  }
  notify();
}

/** Release every axis held by one owner and resume paths with no remaining claim. */
export function releaseAxes(owner: AxisOwner): void {
  const owned = byOwner.get(owner);
  if (!owned) return;
  for (const drive of owned) {
    if (claims.get(drive) !== owner) continue;
    claims.delete(drive);
    drive.positionOverwrite = false;
  }
  byOwner.delete(owner);
  for (const participant of participants) {
    if (participantClaim(participant) === null) participant.resume();
  }
  notify();
}

/** Lifecycle safety net for DES stop/reset/dispose/model-switch paths. */
export function releaseAllAxes(): void {
  for (const owner of [...byOwner.keys()]) releaseAxes(owner);
}

export function isAnyAxisOwned(drives: readonly RVDrive[]): boolean {
  return drives.some((drive) => claims.has(drive));
}

export function axisOwner(drive: RVDrive): AxisOwner | null {
  return claims.get(drive) ?? null;
}

/** Read-only: a copy of the axes `owner` holds (undefined = none); changing the copy never changes a claim. */
export function axesOf(owner: AxisOwner): ReadonlySet<RVDrive> | undefined {
  const owned = byOwner.get(owner);
  return owned && new Set(owned);
}

/** Read-only command gate for planners that participate without claiming axes. */
export function axisParticipantRefusal(drive: RVDrive): string | undefined {
  for (const participant of participants) {
    if (participant.activeRefusal !== undefined && participant.drives.includes(drive) && participant.isActive()) {
      return participant.activeRefusal;
    }
  }
  return undefined;
}

/** Jog must not compete with an active planner, even without an explicit refusal.
 * Keep this stricter gate separate so drive.stop retains its existing enablement. */
export function axisParticipantJogRefusal(drive: RVDrive): string | undefined {
  for (const participant of participants) {
    if (participant.drives.includes(drive) && participant.isActive()) {
      return participant.activeRefusal ?? `Axis '${driveLabel(drive)}' is controlled by '${participant.label}'`;
    }
  }
  return undefined;
}

/** Diagnostics/tests: number of currently claimed drive axes. */
export function claimedAxisCount(): number {
  return claims.size;
}
