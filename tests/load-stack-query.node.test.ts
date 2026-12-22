// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { RVLoadStack } from '../src/core/engine/rv-load-stack';
import { serializeProps } from '../src/plugins/mcp-bridge/rv-mcp-serialize';

describe('LoadStack component query properties (plan-2477 Phase 4)', () => {
  it.each([1, 2])('exposes schema fields and a carton reference without runtime objects (depth %s)', depth => {
    const scene = new Scene();
    const root = new Object3D(); root.name = 'Cell'; scene.add(root);
    const pallet = new Object3D(); pallet.name = 'Pallet'; root.add(pallet);
    const source = new Object3D(); source.name = 'Carton'; pallet.add(source);
    const component = new RVLoadStack(pallet);
    component.CartonMesh = source;
    component.MaxCount = 17;
    component.subscribeChanges(vi.fn());
    const result = serializeProps(component, depth);
    expect(Object.keys(result).sort()).toEqual(Object.keys(RVLoadStack.schema).sort());
    expect(result).toMatchObject({
      Capacity: 17, MaxCount: 17,
      CartonMesh: { type: 'ComponentReference', path: 'Cell/Pallet/Carton', componentType: '' },
      CartonSize: { x: 400, y: 300, z: 250 }, Offset: { x: expect.closeTo(0, 6), y: 144, z: 0 },
    });
    expect(result.Colors).toEqual(component.Colors);
    expect(result.Colors).not.toBe(component.Colors);
    expect(result.Colors as unknown[]).not.toContain(component.Colors[0]);
    expect(JSON.parse(JSON.stringify(result)).CartonMesh).toEqual(result.CartonMesh);
    component.CartonMesh = null;
    expect(serializeProps(component).CartonMesh).toBeNull();
    component.dispose();
  });

  it('preserves the existing shallow format for components without an explicit query snapshot', () => {
    expect(serializeProps({ value: 1.234567, _internal: 'hidden', list: [1], nested: { enabled: true } }))
      .toEqual({ value: 1.2346, nested: { enabled: true } });
  });
});
