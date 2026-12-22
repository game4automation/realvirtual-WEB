// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { RVSensor } from '../src/core/engine/rv-sensor';
import { AABB } from '../src/core/engine/rv-aabb';
import { resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';
import { bindingWorld, connectOverlayInterface, invertedOverlay } from './helpers/signal-overlay-fixture';

afterEach(resetSlotAuthority);

describe('effective feedback on initial connection, reconnect and manual resync', () => {
  it.each(['direct', 'same-channel', 'different-channel'] as const)('%s feedback crosses the transformation exactly once', async kind => {
    const f = bindingWorld();
    const iface = await connectOverlayInterface(f);
    const overlay = invertedOverlay(); const transform = vi.spyOn(overlay, 'transform');
    f.store.setScenarioFault('In', overlay);
    if (kind === 'direct') {
      const node = new Object3D(); node.name = 'Sensor'; node.userData.realvirtual = { Sensor: {} };
      f.scene.add(node); f.registry.registerNode('Sensor', node);
      const sensor = new RVSensor(node, new AABB());
      f.registry.register('Sensor', 'Sensor', sensor);
      f.manager.bind('Sensor', node, { kind: 'direct-feedback', componentPath: '.', slot: 'SensorOccupied',
        signal: 'In', interfaceId: iface.id, direction: 'plcInput', enabled: true });
    } else {
      const name = kind === 'same-channel' ? 'In' : 'Local';
      const node = f.signal(name, 'PLCInputBool');
      f.bind(node, 'In', 'plcInput');
    }
    try {
      f.manager.tick(0.02);
      expect(f.store.getRaw('In')).toBe(false);
      expect(f.store.get('In')).toBe(true);
      transform.mockClear();
      const levels = new Map<string, boolean | number>();
      f.manager.collectFeedbackLevels(levels);
      expect(levels.get('In')).toBe(true);
      expect(transform).not.toHaveBeenCalled();
      f.manager.collectFeedbackLevels(levels);
      expect(transform).not.toHaveBeenCalled();

      iface.incoming({ In: true, Out: false }); iface.onFixedUpdatePre(0.02);
      expect(iface.sent.at(-1)).toEqual({ In: true });
      expect(f.store.getRaw('In')).toBe(false);
      expect(transform.mock.calls.every(([raw]) => raw === false)).toBe(true);
      iface.sent.length = 0;
      iface.resync(); expect(iface.sent).toEqual([{ In: true }]);

      iface.disconnect(); f.manager.tick(1);
      await iface.connect({ autoConnect: false } as InterfaceSettings);
      f.manager.tick(0.02); iface.sent.length = 0;
      iface.incoming({ In: true, Out: true }); iface.onFixedUpdatePre(0.02);
      expect(iface.sent.at(-1)).toEqual({ In: true });
      expect(f.store.getRaw('In')).toBe(false);
      expect(f.store.get('In')).toBe(true);
      expect(iface.sent.every(batch => !('Out' in batch))).toBe(true);
    } finally { iface.dispose(); f.manager.dispose(); }
  });

  it('legacy feedback resync reads the effective channel without transforming it a second time', async () => {
    const f = bindingWorld(); const iface = await connectOverlayInterface(f);
    try {
      f.manager.tick(0.02); iface.finishSync();
      f.store.createWriter('component:sensor', 'component').set('In', true);
      const overlay = invertedOverlay(); const transform = vi.spyOn(overlay, 'transform');
      f.store.setScenarioFault('In', overlay);
      transform.mockClear(); iface.sent.length = 0; iface.resync();
      expect(iface.sent).toEqual([{ In: false }]);
      expect(f.store.getRaw('In')).toBe(true);
      expect(transform).not.toHaveBeenCalled();
    } finally { iface.dispose(); f.manager.dispose(); }
  });

  it('samples a changed direct raw level once and only reads it on subsequent collections', async () => {
    const f = bindingWorld(); const iface = await connectOverlayInterface(f);
    try {
      const node = new Object3D(); node.name = 'Sensor'; node.userData.realvirtual = { Sensor: {} };
      f.scene.add(node); f.registry.registerNode('Sensor', node);
      const sensor = new RVSensor(node, new AABB()); f.registry.register('Sensor', 'Sensor', sensor);
      const sample = vi.spyOn(sensor, 'readFeedbackSlot').mockReturnValue(false);
      f.manager.bind('Sensor', node, { kind: 'direct-feedback', componentPath: '.', slot: 'SensorOccupied',
        signal: 'In', interfaceId: iface.id, direction: 'plcInput', enabled: true });
      f.manager.tick(0.02); iface.finishSync();
      const overlay = invertedOverlay(); const transform = vi.spyOn(overlay, 'transform');
      f.store.setScenarioFault('In', overlay); transform.mockClear();
      // Change the sampled level without emitting a component feedback event:
      // collection itself must admit this raw sample, exactly once.
      sample.mockReturnValue(true);
      const levels = new Map<string, boolean | number>();
      f.manager.collectFeedbackLevels(levels);
      expect(f.store.getRaw('In')).toBe(true);
      expect(levels.get('In')).toBe(false);
      expect(transform).toHaveBeenCalledTimes(1);
      f.manager.collectFeedbackLevels(levels);
      expect(transform).toHaveBeenCalledTimes(1);
    } finally { iface.dispose(); f.manager.dispose(); }
  });
});
