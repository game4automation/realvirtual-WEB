// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { bindingWorld, invertedOverlay } from './helpers/signal-overlay-fixture';

afterEach(resetSlotAuthority);

describe('overlay relay boundaries', () => {
  it.each(['plcInput', 'plcOutput'] as const)('suppresses same-channel %s relays on single and batch writes', direction => {
    const f = bindingWorld();
    const node = f.signal('Same', direction === 'plcInput' ? 'PLCInputBool' : 'PLCOutputBool');
    f.store.registerSignalProvider({ interfaceId: 'overlay-test', signal: 'Same' }, true);
    f.store.setScenarioFault('Same', invertedOverlay());
    f.bind(node, 'Same', direction); f.manager.tick(0.02);
    expect(f.store.getRaw('Same')).toBe(false);
    expect(f.store.get('Same')).toBe(true);
    const warn = vi.spyOn(console, 'warn');
    const writer = f.store.createWriter('interface:plc', 'interface');
    writer.set('Same', true); f.manager.tick(0.02);
    expect(f.store.getRaw('Same')).toBe(true); expect(f.store.get('Same')).toBe(false);
    writer.setMany({ Same: false }); f.manager.tick(0.02);
    expect(f.store.getRaw('Same')).toBe(false); expect(f.store.get('Same')).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore(); f.manager.dispose();
  });

  it('passes effective values as raw to downstream channels and preserves unrelated relays', () => {
    const f = bindingWorld();
    const mid = f.signal('Mid'); const end = f.signal('End'); const other = f.signal('Other');
    f.signal('Source'); f.signal('Unrelated');
    for (const signal of ['Source', 'Unrelated']) f.store.registerSignalProvider({ interfaceId: 'overlay-test', signal }, true);
    f.store.setScenarioFault('Mid', invertedOverlay());
    f.bind(mid, 'Source');
    f.manager.bind('End', end, { kind: 'mapped-signal', componentPath: '.', slot: 'Value',
      sourceKind: 'internal', signal: 'Mid', direction: 'plcOutput', enabled: true });
    f.bind(other, 'Unrelated'); f.manager.tick(0.02);
    const writer = f.store.createWriter('interface:plc', 'interface');
    for (const batch of [false, true]) {
      if (batch) writer.setMany({ Source: false, Unrelated: false });
      else { writer.set('Source', true); writer.set('Unrelated', true); }
      f.manager.tick(0.02);
      expect(f.store.getRaw('Mid')).toBe(!batch);
      expect(f.store.get('Mid')).toBe(batch);
      expect(f.store.getRaw('End')).toBe(batch);
      expect(f.store.get('Other')).toBe(!batch);
    }
    f.manager.dispose();
  });
});
