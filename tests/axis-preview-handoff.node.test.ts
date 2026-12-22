// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { RVDrive } from '../src/core/engine/rv-drive';
import { axisOwner, claimAxes, claimedAxisCount, registerAxisClaimYield, releaseAllAxes, releaseAxes } from '../src/core/engine/rv-axis-ownership';

afterEach(() => releaseAllAxes());

it('restores and releases an opted-in preview synchronously before a competing owner claims', () => {
  const drive = new RVDrive(new Group()), preview = {}, next = {};
  claimAxes([drive], preview);
  const restore = vi.fn(() => { drive.currentPosition = 0; releaseAxes(preview); });
  const off = registerAxisClaimYield(preview, restore);
  try {
    drive.currentPosition = 30; claimAxes([drive], next);
    expect(restore).toHaveBeenCalledOnce(); expect(drive.currentPosition).toBe(0);
    expect(axisOwner(drive)).toBe(next); expect(claimedAxisCount()).toBe(1);
  } finally { off(); }
});

it('validates all non-yielding conflicts before disturbing a preview', () => {
  const a = new RVDrive(new Group()), b = new RVDrive(new Group()), preview = {}, locked = {};
  claimAxes([a], preview); claimAxes([b], locked);
  const restore = vi.fn(() => releaseAxes(preview)), off = registerAxisClaimYield(preview, restore);
  try {
    expect(() => claimAxes([a, b], {})).toThrow('already claimed');
    expect(restore).not.toHaveBeenCalled(); expect(axisOwner(a)).toBe(preview);
  } finally { off(); }
});
