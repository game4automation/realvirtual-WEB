// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import type { RVDrive } from '../src/core/engine/rv-drive';
import { axisOwner, claimAxes, releaseAxes, releaseAllAxes, registerAxisClaimYield } from '../src/core/engine/rv-axis-ownership';

const off: Array<() => void> = [];
afterEach(() => { off.splice(0).forEach(fn => fn()); releaseAllAxes(); });
const axis = (name: string) => ({ name, node: { name }, stop: vi.fn(), positionOverwrite: false }) as unknown as RVDrive;

it('restores the whole preview rig before a competing owner can write even one axis', () => {
  const arm = axis('Arm'), rail = axis('Rail'), preview = {}, competitor = {};
  claimAxes([arm, rail], preview);
  const restored = vi.fn(() => {
    expect(axisOwner(arm)).toBe(preview); expect(axisOwner(rail)).toBe(preview);
    releaseAxes(preview);
  });
  off.push(registerAxisClaimYield(preview, restored));
  claimAxes([arm], competitor);
  expect(restored).toHaveBeenCalledOnce();
  expect(axisOwner(arm)).toBe(competitor); expect(axisOwner(rail)).toBeNull();
});

it('validates all hard conflicts before asking any preview to restore', () => {
  const arm = axis('Arm'), other = axis('Other'), preview = {}, competitor = {}, hardOwner = {};
  claimAxes([arm], preview); claimAxes([other], hardOwner);
  const restored = vi.fn(() => releaseAxes(preview));
  off.push(registerAxisClaimYield(preview, restored));
  expect(() => claimAxes([arm, other], competitor)).toThrow('already claimed');
  expect(restored).not.toHaveBeenCalled();
  expect(axisOwner(arm)).toBe(preview); expect(axisOwner(other)).toBe(hardOwner);
});

it('rejects a callback that did not release its claim before stopping any requested axis', () => {
  const arm = axis('Arm'), free = axis('Free'), preview = {};
  claimAxes([arm], preview);
  off.push(registerAxisClaimYield(preview, () => {}));
  expect(() => claimAxes([free, arm], {})).toThrow('did not yield');
  expect(axisOwner(free)).toBeNull(); expect(free.stop).not.toHaveBeenCalled();
});

