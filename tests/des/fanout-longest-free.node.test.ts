// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { transferFixture } from './phase2-transfer-fixture';

function fanout() {
  const f = transferFixture([
    ...[1, 3, 2].map(ProcessingTime => ({ type: 'Station', props: { ProcessingTime } })),
    { type: 'Sink' },
  ]);
  const [sender, left, right, sink] = f.parts;
  sender.nextComponents = [left, right];
  left.nextComponents = [sink];
  right.previousComponents = [sender];
  sink.previousComponents = [left, right];
  return { ...f, sender, left, right };
}

it('chooses the longest-free successor, skipping failed targets, including after restore', () => {
  const { sender, left, right, runner, advance } = fanout();
  left.acceptMU(runner.createMU());
  right.acceptMU(runner.createMU());
  advance(3);
  expect([left.freeSince, right.freeSince]).toEqual([3, 2]);
  sender.acceptMU(runner.createMU());
  const snap = JSON.parse(runner.snapshotJson());
  for (const restore of [false, true]) {
    if (restore) runner.restoreFull(snap);
    advance(4);
    expect(right.currentLoad).toBe(1);
    expect(left.currentLoad).toBe(0);
  }
  runner.restoreFull(snap);
  right.setFailure(true);
  advance(4);
  expect(left.currentLoad).toBe(1);
  expect(right.currentLoad).toBe(0);
});

it('waits at both full targets until the first release, including after restore', () => {
  const { sender, left, right, runner, advance } = fanout();
  left.acceptMU(runner.createMU());
  right.acceptMU(runner.createMU());
  const waiting = runner.createMU();
  sender.acceptMU(waiting);
  advance(1);
  const snap = JSON.parse(runner.snapshotJson());
  for (const restore of [false, true]) {
    if (restore) runner.restoreFull(snap);
    expect(sender.snapshotBlockedMUs()).toHaveLength(2);
    advance(2);
    expect(right.heldMUs.map(mu => mu.id)).toEqual([waiting.id]);
    expect(sender.snapshotBlockedMUs()).toHaveLength(0);
    expect(sender.totalProcessed).toBe(1);
  }
});

it.each([0, 1])('waits at both targets and wakes on repair of target %i, including after restore', index => {
  const { sender, left, right, runner, advance } = fanout();
  const target = [left, right][index];
  left.setFailure(true);
  right.setFailure(true);
  sender.acceptMU(runner.createMU());
  advance(1);
  expect(sender.snapshotBlockedMUs().map(([c]) => c.path).sort()).toEqual([left.path, right.path].sort());
  const snap = JSON.parse(runner.snapshotJson());
  for (const restore of [false, true]) {
    if (restore) runner.restoreFull(snap);
    expect(sender.currentLoad).toBe(1);
    target.setFailure(false);
    expect(target.currentLoad).toBe(1);
    expect(sender.currentLoad).toBe(0);
    expect(sender.snapshotBlockedMUs()).toHaveLength(0);
  }
});
