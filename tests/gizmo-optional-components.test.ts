// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Scene } from 'three';
import type { ComponentContext, RVComponent } from '../src/core/engine/rv-component-registry';
import { ErrorStore } from '../src/core/engine/rv-error-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVSafetyDoor } from '../src/core/engine/rv-safety-door';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVWebError } from '../src/core/engine/rv-web-error';
import { RVWebSensor } from '../src/core/engine/rv-web-sensor';
import { RVWebVisibility } from '../src/core/engine/rv-web-visibility';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';

function makeContext() {
  const scene = new Scene();
  const node = new Mesh(new BoxGeometry(1, 2, 0.1), new MeshBasicMaterial());
  node.name = 'Part';
  scene.add(node);
  const registry = new NodeRegistry();
  registry.registerNode('Part', node);
  // Deliberately omit gizmoManager, as the embed host does.
  const ctx = {
    scene,
    root: node,
    registry,
    signalStore: new SignalStore(),
    transportManager: new RVTransportManager(),
    errorStore: new ErrorStore(),
    events: new EventEmitter<ViewerEvents>(),
  } satisfies ComponentContext;
  return { ctx, node };
}

describe('components hosted without gizmo overlays', () => {
  let fixture: ReturnType<typeof makeContext>;
  let components: RVComponent[];

  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fixture = makeContext();
    components = [];
  });

  afterEach(() => {
    try {
      for (const component of components) component.dispose?.();
      fixture.ctx.signalStore.clear();
      fixture.ctx.events.removeAllListeners();
      fixture.node.geometry.dispose();
      fixture.node.material.dispose();
      fixture.ctx.scene.clear();
      expect(console.error).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('WebVisibility skips initialization and ignores visibility/error signals', () => {
    const { ctx, node } = fixture;
    ctx.signalStore.register('Visible', 'Visible', false);
    ctx.signalStore.register('Error', 'Error', true);
    const subscribe = vi.spyOn(ctx.signalStore, 'subscribeByPath');
    const component = new RVWebVisibility(node);
    components.push(component);
    component.SignalVisible = 'Visible';
    component.SignalError = 'Error';
    component.DefaultVisible = false;

    expect(() => component.init(ctx)).not.toThrow();
    expect(() => component.onSceneReady(ctx)).not.toThrow();
    ctx.signalStore.set('Visible', true);
    ctx.signalStore.set('Visible', false);
    ctx.signalStore.set('Error', false);
    ctx.signalStore.set('Error', true);

    expect(subscribe).not.toHaveBeenCalled();
    expect(node.visible).toBe(true);
    expect(component.isVisibleNow()).toBe(true);
    expect(component.isErrorActive()).toBe(false);
    expect(ctx.errorStore.getActive()).toHaveLength(0);
    expect(node.userData._rvType).toBeUndefined();
    expect(node.children).toHaveLength(0);
  });

  it('WebError stays inactive and does not subscribe to its error signal', () => {
    const { ctx, node } = fixture;
    ctx.signalStore.register('Error', 'Error', true);
    const subscribe = vi.spyOn(ctx.signalStore, 'subscribeByPath');
    const component = new RVWebError(node);
    components.push(component);
    component.SignalError = 'Error';

    expect(() => component.init(ctx)).not.toThrow();
    expect(() => component.onSceneReady(ctx)).not.toThrow();
    ctx.signalStore.set('Error', false);
    ctx.signalStore.set('Error', true);

    expect(subscribe).not.toHaveBeenCalled();
    expect(component.isActive()).toBe(false);
    expect(ctx.errorStore.getActive()).toHaveLength(0);
    expect(node.userData._rvType).toBeUndefined();
    expect(node.children).toHaveLength(0);
  });

  it('WebSensor skips its gizmos, label and signal subscription', () => {
    const { ctx, node } = fixture;
    ctx.signalStore.register('Sensor', 'Sensor', true);
    const subscribe = vi.spyOn(ctx.signalStore, 'subscribeByPath');
    const component = new RVWebSensor(node);
    components.push(component);
    component.SignalBool = 'Sensor';
    component.Label = 'Sensor label';

    expect(() => component.init(ctx)).not.toThrow();
    ctx.signalStore.set('Sensor', false);
    ctx.signalStore.set('Sensor', true);

    expect(subscribe).not.toHaveBeenCalled();
    expect(component.getCurrentState()).toBe('low');
    expect(node.userData._rvType).toBeUndefined();
    expect(node.children).toHaveLength(0);
  });

  it('SafetyDoor keeps its local outline and skips halo, label and event subscription', () => {
    const { ctx, node } = fixture;
    const subscribe = vi.spyOn(ctx.events, 'on');
    const component = new RVSafetyDoor(node);
    components.push(component);

    expect(() => component.init(ctx)).not.toThrow();
    expect(() => component.onSceneReady(ctx)).not.toThrow();
    const overlay = node.getObjectByName('safetydoor:Part');
    expect(overlay).toBeDefined();
    expect(overlay!.children).toHaveLength(1);
    expect(overlay!.children[0].type).toBe('LineSegments');
    expect(subscribe).not.toHaveBeenCalled();
    ctx.events.emit('safety-door:show-all', { show: false });
    expect(overlay!.children[0].visible).toBe(true);
    expect(node.children).toEqual([overlay]);
    expect(ctx.scene.children).toEqual([node]);
  });
});
