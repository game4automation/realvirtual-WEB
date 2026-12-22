// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { Group } from 'three';
import { RVDrive } from '../src/core/engine/rv-drive';
import { driveParticipant } from '../src/plugins/des/rv-des-drive-participant';
import { toSnapshotData } from '../src/plugins/des/rv-snapshot-contract';
import { captureRunState, restoreRunState } from '../src/plugins/des/rv-des-drive-state';

function drive() {
  const d = new RVDrive(new Group()); d.initDrive(); return d;
}
function commit(d: RVDrive, p: number) { d.currentPosition = p; d.update(1 / 60); }
it.each(['recording', 'multiuser-follower', 'coupling'])('%s starts each overwrite session at zero speed', user => {
  const d = drive();
  if (user === 'multiuser-follower') { d.onOwnershipChanged(false); d.onOwnershipChanged(true); }
  d.positionOverwrite = true; commit(d, 200); expect(d.currentSpeed).toBe(0);
  commit(d, 201); expect(d.signedSpeed).toBe(60);
  d.positionOverwrite = false; d.update(1 / 60); d.positionOverwrite = true;
  commit(d, 300); expect(d.currentSpeed).toBe(0);
  d.onOwnershipChanged(false); commit(d, 400); expect(d.currentSpeed).toBe(0);
  d.reset(); d.positionOverwrite = true; commit(d, 500); expect(d.currentSpeed).toBe(0);
});
it.each([false, true])('DES snapshot preserves priming=%s and subsequent ticks exactly', primed => {
  const a = drive(), b = drive(); a.positionOverwrite = true;
  if (primed) commit(a, 200);
  const saved = captureRunState(a); restoreRunState(b, saved);
  expect(captureRunState(b)).toEqual(saved);
  for (const p of [201, 202, 201, 199]) {
    commit(a, p); commit(b, p); expect(captureRunState(b)).toEqual(captureRunState(a));
  }
});
it.each([false, true])('cancelled preview capture/restore preserves priming=%s', primed => {
  const a = drive(), b = drive();
  a.positionOverwrite = b.positionOverwrite = true;
  if (primed) { commit(a, 200); commit(b, 200); }
  const saved = b.captureOverwriteState(), position = b.currentPosition, speed = b.currentSpeed;
  b.positionOverwrite = false; b.update(1 / 60); b.positionOverwrite = true; commit(b, 900);
  b.currentPosition = position; b.currentSpeed = speed; b.restoreOverwriteState(saved);
  expect(b.captureOverwriteState()).toEqual(a.captureOverwriteState());
  for (const p of [201, 202, 203]) {
    commit(a, p); commit(b, p);
    expect([b.currentPosition, b.signedSpeed, b.captureOverwriteState()])
      .toEqual([a.currentPosition, a.signedSpeed, a.captureOverwriteState()]);
  }
});

it('accepts a legacy DES v2 frame without overwrite priming and safely primes the first tick', () => {
  const d = drive(); d.positionOverwrite = true; commit(d, 200);
  const participant = driveParticipant(new Map([['axis', d]]));
  const legacy = participant.capture() as Array<{ drive: Record<string, unknown> }>;
  delete legacy[0].drive._overwritePrimed;
  const wire = toSnapshotData(legacy, { participant: participant.key, ...participant.schema });
  expect(participant.version).toBe(2);
  expect(participant.validate!(wire)).toEqual([]);
  const prepared = participant.prepare!(wire);
  participant.commit!(prepared); participant.apply();
  expect(captureRunState(d)._overwritePrimed).toBe(false);
  commit(d, 900); expect(d.currentSpeed).toBe(0);
  commit(d, 901); expect(d.signedSpeed).toBe(60);
  // Migration does not weaken rejection of other missing fields or invalid flag types.
  legacy[0].drive._overwritePrimed = 'false';
  expect(participant.validate!(toSnapshotData(legacy, { participant: participant.key, ...participant.schema }))).not.toEqual([]);
  delete legacy[0].drive._overwritePrimed; delete legacy[0].drive.currentPosition;
  expect(participant.validate!(toSnapshotData(legacy, { participant: participant.key, ...participant.schema }))).not.toEqual([]);
});

it('an off tick clears priming even when the non-owner update returns early', () => {
  const d = drive(); d.positionOverwrite = true;
  commit(d, 200); commit(d, 201); expect(d.captureOverwriteState().primed).toBe(true);
  d.positionOverwrite = false; d.isOwner = false;
  d.update(1 / 60);
  expect(d.captureOverwriteState().primed).toBe(false);
  d.isOwner = true; d.positionOverwrite = true;
  commit(d, 900); expect(d.currentSpeed).toBe(0);
  commit(d, 901); expect(d.signedSpeed).toBe(60);
});
