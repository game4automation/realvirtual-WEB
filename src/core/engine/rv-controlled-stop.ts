// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-controlled-stop.ts — collects the axes a takeover claim stops (plan-2406 Phase 3C).
 *
 * A runtime scope change into per-signal ownership is a CONTROLLED STOP, the way a PLC treats a mode
 * change: every drive that was moving when its first signal was claimed is stopped (RVDrive), and the
 * connection-mode controller reports ONE notice naming those axes. The controller brackets the claim
 * pass with begin / end; a drive notes itself in between. Outside a bracket nothing is recorded, so a
 * drive stopped by anything else leaves no trace here. Edge-only: never touched per tick or per write.
 */

/** What the notice needs of a stopped drive. */
export interface StoppedAxis {
  readonly name: string;
  readonly isRunning: boolean;
  readonly jogForward: boolean;
  readonly jogBackward: boolean;
  readonly currentPosition: number;
  readonly currentSpeed: number;
}

/** A drive stopped by a claim, with the position it stopped at. */
export interface StoppedRecord { readonly axis: StoppedAxis; readonly position: number }

/**
 * An axis counts as RESUMED when its run / jog flags are set or it moved since it stopped (a follower
 * moves without any flag), or it has speed; everything else stays stopped.
 */
export function hasResumed(record: StoppedRecord): boolean {
  const axis = record.axis;
  return axis.isRunning || axis.jogForward || axis.jogBackward || axis.currentSpeed !== 0 || axis.currentPosition !== record.position;
}

let collected: StoppedRecord[] | null = null;

/** True while a collection is open (an inner pass then reports into the outer one). */
export function isCollectingControlledStops(): boolean { return collected !== null; }

/** Start collecting the axes stopped by the claims that follow. */
export function beginControlledStopCollection(): void { collected = []; }

/** A drive that was moving was stopped by a claim; ignored outside a collection. */
export function noteControlledStop(axis: StoppedAxis): void { collected?.push({ axis, position: axis.currentPosition }); }

/** Stop collecting and return the stopped axes (empty when none was moving). */
export function endControlledStopCollection(): StoppedRecord[] {
  const axes = collected ?? [];
  collected = null;
  return axes;
}
