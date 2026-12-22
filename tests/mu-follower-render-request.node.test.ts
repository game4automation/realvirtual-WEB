// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2620 A: the viewer renders on demand and a follower runs no simulation. A received
// packet must request its own frame, and the interpolation keeps requesting frames until it
// has reached its target - otherwise the guest freezes until the mouse moves.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetFollowerBootForTests } from '../src/core/engine/rv-follower-flag';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { muApplierFixture } from './helpers/mu-applier-fixture';
import { deliverMu } from './helpers/mu-test-sender';

beforeEach(() => { _resetFollowerBootForTests(true); });
afterEach(() => { resetSlotAuthority(); _resetFollowerBootForTests(null); });

describe('follower requests frames without input (plan-2620 A)', () => {
  it('an accepted delta asks for a frame and is applied in the very next frame', async () => {
    const f = muApplierFixture({ options: { interpDelayMs: 50 } });
    const dirty = vi.fn();
    (f.host as { markRenderDirty?: () => void }).markRenderDirty = dirty;
    try {
      f.store.register('Run', 'Cell/Run', false, 'PLCOutputBool');
      f.mode.enter(); f.applier.expectSnapshot();
      await deliverMu(await f.sender.snapshot(), f.applier);
      f.frame(1000);
      dirty.mockClear();
      // No input, no simulation: only the packet itself may trigger the render.
      await deliverMu(await f.sender.signalDelta([{ name: 'Run', value: true }]), f.applier);
      expect(dirty).toHaveBeenCalled();
      expect(f.store.get('Run')).toBe(false);
      f.frame(1016);
      expect(f.store.get('Run')).toBe(true);
    } finally { f.dispose(); }
  });

  it('keeps requesting frames while a drive interpolates and stops once it is at rest', async () => {
    const f = muApplierFixture({ options: { interpDelayMs: 50 } });
    const dirty = vi.fn();
    (f.host as { markRenderDirty?: () => void }).markRenderDirty = dirty;
    try {
      f.mode.enter(); f.applier.expectSnapshot();
      await deliverMu(await f.sender.snapshot({ drives: [{ a: '#drive', p: 0, s: 0 }] }), f.applier);
      f.frame(1000);
      f.sender.simTime = 0.1;
      await deliverMu(await f.sender.driveSync([{ a: '#drive', p: 10, s: 0 }]), f.applier);
      dirty.mockClear();
      f.frame(1100);
      const mid = f.drive.currentPosition;
      expect(mid).toBeGreaterThan(0); expect(mid).toBeLessThan(10);
      expect(dirty).toHaveBeenCalled(); // target not reached: the next frame is requested
      dirty.mockClear();
      f.frame(5000); // long after the hold limit: the pose rests
      f.frame(5016);
      expect(dirty).not.toHaveBeenCalled();
    } finally { f.dispose(); }
  });
});
