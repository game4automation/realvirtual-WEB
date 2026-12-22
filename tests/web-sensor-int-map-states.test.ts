// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, Object3D, Scene } from 'three';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { GizmoOverlayManager } from '../src/core/engine/rv-gizmo-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerSignal } from '../src/core/engine/rv-signal-construction';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVWebSensor, WebSensorConfig, type WebSensorState } from '../src/core/engine/rv-web-sensor';

describe('WebSensor integer condition states', () => {
  it('starts grey from authored Status.Value=-1 and maps -1/0/1/2/3 without a plugin', () => {
    const scene = new Scene();
    const node = new Mesh(new BoxGeometry()); node.name = 'Motor'; scene.add(node);
    const signalNode = new Object3D(); signalNode.name = 'Condition'; scene.add(signalNode);
    const signals = new SignalStore();
    const registry = new NodeRegistry();
    expect(registerSignal(signalNode, 'PLCOutputInt', {
      Name: 'Condition', Status: { Value: -1 },
    }, 'Condition', signals, registry)).toBe(true);
    const gizmos = new GizmoOverlayManager(scene);
    const sensor = new RVWebSensor(node);
    sensor.SignalInt = 'Condition';
    sensor.IntStateMap = '-1:low,0:high,1:warning,2:error,3:error';
    try {
      sensor.init({ scene, signalStore: signals, gizmoManager: gizmos } as ComponentContext);
      expect(signals.get('Condition')).toBe(-1);
      expect(sensor.getCurrentState()).toBe('low');
      expect(WebSensorConfig.stateStyles.low.color).toBe(0x808080);
      const writer = signals.createWriter('condition-test', 'plugin');
      const cases: Array<[number, WebSensorState]> = [[-1, 'low'], [0, 'high'], [1, 'warning'], [2, 'error'], [3, 'error']];
      for (const [value, state] of cases) {
        writer.set('Condition', value);
        expect(sensor.getCurrentState()).toBe(state);
      }
    } finally {
      sensor.dispose(); gizmos.dispose(); node.geometry.dispose();
    }
  });
});
