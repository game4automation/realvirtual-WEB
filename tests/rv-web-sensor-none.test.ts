// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, Scene } from 'three';
import { GizmoOverlayManager, type GizmoShape } from '../src/core/engine/rv-gizmo-manager';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVWebSensor, initWebSensor, parseIntStateMap, resetWebSensorConfig } from '../src/core/engine/rv-web-sensor';

afterEach(() => { resetWebSensorConfig(); vi.restoreAllMocks(); });

describe('WebSensor none state', () => {
  it('accepts none case-insensitively without changing the default map', () => {
    expect([...parseIntStateMap('-1:NONE,0:none,1:warning,2:error,3:error')]).toEqual([
      [-1, 'none'], [0, 'none'], [1, 'warning'], [2, 'error'], [3, 'error'],
    ]);
    expect([...parseIntStateMap('')]).toEqual([[0, 'low'], [1, 'high'], [2, 'warning'], [3, 'error']]);
  });

  it.each<GizmoShape>(['mesh-glow-hull', 'sphere', 'mesh-overlay'])('hides %s and labels, stops blinking and restores repeatedly', (shape) => {
    // Even style overrides cannot make the none state visible or blinking.
    initWebSensor({ defaultShape: shape, stateStyles: { none: { opacity: 1, blinkHz: 5 } } });
    const scene = new Scene();
    const manager = new GizmoOverlayManager(scene);
    const create = vi.spyOn(manager, 'create');
    const store = new SignalStore();
    store.register('Condition', 'Condition', 0);
    const node = new Mesh(new BoxGeometry());
    scene.add(node);
    const sensor = new RVWebSensor(node);
    sensor.SignalInt = 'Condition';
    sensor.IntStateMap = '-1:none,0:none,1:warning,2:error,3:error';
    sensor.Label = 'Condition';
    try {
      sensor.init({ scene, signalStore: store, gizmoManager: manager } as any);
      const hull = create.mock.results[0].value;
      const label = create.mock.results[1].value;
      const update = vi.spyOn(hull, 'update');
      expect(sensor.getCurrentState()).toBe('none');
      sensor.setLabelVisible(true);
      expect(hull.root.visible).toBe(false);
      expect(label.root.visible).toBe(false);
      for (let i = 0; i < 3; i++) {
        store.set('Condition', 1);
        expect(sensor.getCurrentState()).toBe('warning');
        expect(hull.root.visible).toBe(true);
        expect(label.root.visible).toBe(true);
        expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ blinkHz: 1, opacity: 0.95, emissiveIntensity: 2.5 }));
        store.set('Condition', 0);
        expect(update).toHaveBeenLastCalledWith(expect.objectContaining({ blinkHz: 0, opacity: 0, emissiveIntensity: 0 }));
        sensor.onHover(true);
        manager.tick(i * 1000);
        expect(sensor.getCurrentState()).toBe('none');
        expect(hull.root.visible).toBe(false);
        expect(label.root.visible).toBe(false);
        expect(node.visible).toBe(true);
      }
      // Label visibility changes while hidden are honoured on the next warning.
      sensor.setLabelVisible(false);
      store.set('Condition', 2);
      expect(sensor.getCurrentState()).toBe('error');
      expect(hull.root.visible).toBe(true);
      expect(label.root.visible).toBe(false);
      store.set('Condition', -1);
      expect(hull.root.visible).toBe(false);
    } finally {
      sensor.dispose();
      manager.dispose();
      node.geometry.dispose();
    }
  });
});
