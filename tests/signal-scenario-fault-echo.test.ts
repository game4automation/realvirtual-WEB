// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { bindingWorld, connectOverlayInterface, constantOverlay, invertedOverlay } from './helpers/signal-overlay-fixture';

afterEach(resetSlotAuthority);

describe('faulted PLC input gateway echoes after synchronization', () => {
  it.each(['Inverted', 'StuckTrue'] as const)('%s retains raw and effective levels after sending and receiving an echo', async kind => {
    const f = bindingWorld(); f.signal('In', 'PLCInputBool');
    const iface = await connectOverlayInterface(f);
    try {
      f.manager.tick(0.02); iface.finishSync(); iface.onFixedUpdatePost(0.02);
      iface.sent.length = 0;
      const overlay = kind === 'Inverted' ? invertedOverlay() : constantOverlay(true);
      const transform = vi.spyOn(overlay, 'transform');
      f.store.setScenarioFault('In', overlay);
      iface.onFixedUpdatePost(0.02);
      expect(iface.sent.at(-1)).toEqual({ In: true });
      transform.mockClear();
      iface.incoming({ In: true, Out: true }); iface.onFixedUpdatePre(0.02);
      expect(f.store.getRaw('In')).toBe(false);
      expect(f.store.get('In')).toBe(true);
      expect(f.store.get('Out')).toBe(true);
      expect(transform).not.toHaveBeenCalled();
      // The protection also holds without an outstanding send/echo marker.
      iface.incoming({ In: true }); iface.onFixedUpdatePre(0.02);
      iface.onFixedUpdatePost(0.02);
      expect(f.store.getRaw('In')).toBe(false);
      expect(f.store.get('In')).toBe(true);
      expect(transform).not.toHaveBeenCalled();
      f.store.clearScenarioFault('In');
      expect(f.store.get('In')).toBe(false);
    } finally { iface.dispose(); f.manager.dispose(); }
  });

  it('accepts fresh PLC output samples while a fault is installed', async () => {
    const f = bindingWorld(); f.signal('Out');
    const iface = await connectOverlayInterface(f);
    try {
      f.manager.tick(0.02); iface.finishSync();
      f.store.setScenarioFault('Out', invertedOverlay());
      iface.incoming({ Out: true }); iface.onFixedUpdatePre(0.02);
      expect(f.store.getRaw('Out')).toBe(true);
      expect(f.store.get('Out')).toBe(false);
    } finally { iface.dispose(); f.manager.dispose(); }
  });
});
