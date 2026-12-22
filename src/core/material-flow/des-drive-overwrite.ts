// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * des-drive-overwrite.ts — the drives a DES drive tween took over, handed back on the switch
 * into continuous.
 *
 * A DES drive tween (`scheduleDriveMove`) writes the real drive with `positionOverwrite = true`,
 * so the continuous integrator does not fight the tween while DES runs. Nothing cleared that
 * flag when the kernel switched back: the drive kept skipping its own motion, a continuous
 * `moveTo` never arrived and a turntable stood forever in `rotating_out` with its part on the
 * disc. The tween registers every drive it overwrites here; `ContinuousRunner.start` releases
 * them. Only drives the DES tween took are touched — an overwrite owned by someone else
 * (multiuser follower, recording, axis ownership) is never registered here.
 */

/** The part of a drive the release touches (structurally `RVDrive`). */
export interface DesOverwrittenDrive {
  positionOverwrite: boolean;
}

const taken = new Set<DesOverwrittenDrive>();

/** A DES drive tween writes this drive (sets its `positionOverwrite`). */
export function takeDriveForDes(drive: DesOverwrittenDrive): void {
  drive.positionOverwrite = true;
  taken.add(drive);
}

/** Switch into continuous: every drive a DES tween took moves under its own control again. */
export function releaseDesDrives(): void {
  for (const drive of taken) drive.positionOverwrite = false;
  taken.clear();
}
