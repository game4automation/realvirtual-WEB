// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { bindingWorld, connectOverlayInterface, invertedOverlay } from './helpers/signal-overlay-fixture';

afterEach(resetSlotAuthority);

describe('overlay PLC direction', () => {
  it('publishes effective PLC inputs through the normal adapter output, never the force sink', async () => {
    const f = bindingWorld(); f.signal('In', 'PLCInputBool');
    const iface = await connectOverlayInterface(f);
    try {
      f.manager.tick(0.02); iface.finishSync(); iface.sent.length = 0;
      const sink = vi.fn(); f.store.setForceSink(sink);
      f.store.setScenarioFault('In', invertedOverlay());
      iface.onFixedUpdatePost(0.02);
      expect(iface.sent.at(-1)).toEqual({ In: true });
      f.store.createWriter('component:sensor', 'component').set('In', true);
      iface.onFixedUpdatePost(0.02);
      expect(iface.sent.at(-1)).toEqual({ In: false });
      expect(f.store.getRaw('In')).toBe(true);
      expect(sink).not.toHaveBeenCalled();
    } finally { iface.dispose(); f.manager.dispose(); }
  });

  it('delivers a PLC output fault to a model slot and sends nothing to CONNECT', async () => {
    const f = bindingWorld(); const out = f.signal('Out');
    const iface = await connectOverlayInterface(f);
    try {
      f.bind(out, 'Out'); f.manager.tick(0.02); iface.finishSync(); iface.sent.length = 0;
      const values: Array<boolean | number> = [];
      f.store.subscribe('Out', v => values.push(v as boolean | number));
      f.store.setScenarioFault('Out', invertedOverlay());
      iface.incoming({ Out: true }); iface.onFixedUpdatePre(0.02);
      f.manager.tick(0.02); iface.onFixedUpdatePost(0.02);
      expect(f.store.getRaw('Out')).toBe(true);
      expect(f.store.get('Out')).toBe(false);
      expect(values).toEqual([true, false]);
      expect(iface.sent).toEqual([]);
    } finally { iface.dispose(); f.manager.dispose(); }
  });
});
