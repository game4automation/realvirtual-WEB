// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { Object3D, PerspectiveCamera, Scene } from 'three';
import { GizmoOverlayManager } from '../src/core/engine/rv-gizmo-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RobotPointMarkers } from '../src/core/engine/rv-robot-point-markers';
import { drawnRobotPoints, pointMarkerGizmos } from '../src/core/engine/rv-robot-tools-port';

const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).reverse().forEach(dispose => dispose());
  vi.restoreAllMocks();
});

function fixture() {
  const canvas = document.createElement('canvas'), button = document.createElement('button');
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:800px;height:600px';
  button.style.cssText = 'position:fixed;left:380px;top:280px;width:40px;height:40px';
  document.body.append(canvas, button);
  const scene = new Scene(), camera = new PerspectiveCamera(50, 800 / 600, .1, 100);
  camera.position.z = 8; camera.updateMatrixWorld(true);
  const node = new Object3D(); scene.add(node);
  const registry = new NodeRegistry(); registry.registerNode('Point', node);
  const gizmos = new GizmoOverlayManager(scene);
  const handle = gizmos.create(node, { shape: 'sphere', color: 0xce93d8, opacity: .95,
    size: .28, attachToNode: true, excludeFromRaycast: true });
  drawnRobotPoints.set(handle, { node, path: node, robot: node });
  scene.updateMatrixWorld(true);
  const select = vi.fn();
  const markers = new RobotPointMarkers({ scene, camera, renderer: { domElement: canvas },
    raycastManager: null, pointerPickBlocked: false, registry, selectionManager: { select } });
  pointMarkerGizmos.set(scene, () => null);
  disposers.push(() => {
    markers.dispose(); pointMarkerGizmos.delete(scene); drawnRobotPoints.delete(handle);
    gizmos.destroy(); canvas.remove(); button.remove();
  });
  const rect = canvas.getBoundingClientRect();
  const event = (type: string) => new PointerEvent(type, { bubbles: true, cancelable: true,
    pointerId: 1, button: 0, buttons: 0,
    clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 });
  return { canvas, button, markers, select, handle, event };
}

it('leaves a button press and its subsequent click above a drawn point untouched', () => {
  const { button, markers, select, event } = fixture();
  const pick = vi.spyOn(markers, 'pick');
  const down = event('pointerdown'), stop = vi.spyOn(down, 'stopImmediatePropagation');
  button.dispatchEvent(down);
  expect(pick).not.toHaveBeenCalled();
  expect(down.defaultPrevented).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
  const clicked = vi.fn(); button.addEventListener('click', clicked);
  button.dispatchEvent(event('pointerup'));
  const click = event('click'); button.dispatchEvent(click);
  expect(click.defaultPrevented).toBe(false);
  expect(clicked).toHaveBeenCalledOnce();
});

it('still claims a canvas press on the same drawn point', () => {
  const { canvas, markers, select, event } = fixture();
  const pick = vi.spyOn(markers, 'pick');
  const down = event('pointerdown'), stop = vi.spyOn(down, 'stopImmediatePropagation');
  canvas.dispatchEvent(down);
  expect(pick).toHaveBeenCalledOnce();
  expect(down.defaultPrevented).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
  expect(select).toHaveBeenCalledWith('Point');
});

it('clears marker hover when the pointer moves onto a UI element', () => {
  const { canvas, button, markers, handle, event } = fixture();
  canvas.dispatchEvent(event('pointermove'));
  expect(canvas.style.cursor).toBe('pointer');
  expect(handle.root.userData._pathPointHovered).toBe(true);
  const pick = vi.spyOn(markers, 'pick');
  button.dispatchEvent(event('pointermove'));
  expect(pick).not.toHaveBeenCalled();
  expect(canvas.style.cursor).not.toBe('pointer');
  expect(handle.root.userData._pathPointHovered).toBeUndefined();
});

it('preserves synthetic presses without an Element target', () => {
  const { markers, select, event } = fixture();
  const down = event('pointerdown');
  markers.press(down, null);
  expect(down.defaultPrevented).toBe(true);
  expect(select).toHaveBeenCalledWith('Point');
});
