// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Object3D, PerspectiveCamera, Scene } from 'three';
import { TransformGizmo, type TransformGizmoHandle, type TransformGizmoHost } from '../src/core/engine/rv-transform-gizmo';

const disposers: Array<() => void> = [];
afterEach(() => {
  disposers.splice(0).reverse().forEach(dispose => dispose());
  vi.restoreAllMocks();
});

function fixture() {
  const canvas = document.createElement('canvas'), button = document.createElement('button');
  canvas.style.cssText = 'position:fixed;left:0;top:0;width:400px;height:400px';
  button.style.cssText = 'position:fixed;left:180px;top:180px;width:40px;height:40px';
  document.body.append(canvas, button);
  const scene = new Scene(), camera = new PerspectiveCamera(50, 1, .01, 100);
  camera.position.z = 10; camera.updateMatrixWorld(true);
  const node = new Object3D(); scene.add(node); scene.updateMatrixWorld(true);
  const host: TransformGizmoHost = { camera, renderer: { domElement: canvas }, scene,
    controls: { enabled: true }, markRenderDirty: vi.fn(), markShadowsDirty: vi.fn() };
  const onDragStart = vi.fn(), onChange = vi.fn(), onDragEnd = vi.fn();
  const cursorFor = vi.fn(() => 'crosshair');
  const gizmo = new TransformGizmo(host, { preferCenter: true, onDragStart, onChange, onDragEnd, cursorFor });
  disposers.push(() => { gizmo.dispose(); canvas.remove(); button.remove(); });
  gizmo.attach([node]); gizmo.update();
  const rect = canvas.getBoundingClientRect();
  const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
  const event = (type: string, clientX = x, clientY = y) => new PointerEvent(type, {
    bubbles: true, cancelable: true, pointerId: 7, pointerType: 'mouse', button: 0,
    buttons: type === 'pointerup' ? 0 : 1, clientX, clientY,
  });
  const hovered = () => (gizmo as unknown as { _hovered: TransformGizmoHandle | null })._hovered;
  return { canvas, button, gizmo, host, node, onDragStart, onChange, onDragEnd, cursorFor, hovered, rect, x, y, event };
}

it('leaves a button press above a real handle untouched, but claims the same canvas coordinates', () => {
  const { canvas, button, gizmo, host, node, onDragStart, event, x, y } = fixture();
  // Real DOM layout puts the button over the projected centre handle; no mocked pick or bounds.
  expect(document.elementFromPoint(x, y)).toBe(button);
  const downstream = vi.fn(); button.addEventListener('pointerdown', downstream);
  const down = event('pointerdown');
  const stop = vi.spyOn(down, 'stopPropagation'), stopImmediate = vi.spyOn(down, 'stopImmediatePropagation');
  button.dispatchEvent(down);
  expect(gizmo.isDragging).toBe(false);
  expect(host.controls.enabled).toBe(true);
  expect(onDragStart).not.toHaveBeenCalled();
  expect(down.defaultPrevented).toBe(false);
  expect(stop).not.toHaveBeenCalled(); expect(stopImmediate).not.toHaveBeenCalled();
  expect(downstream).toHaveBeenCalledOnce();

  const canvasDownstream = vi.fn(); canvas.addEventListener('pointerdown', canvasDownstream);
  const canvasDown = event('pointerdown');
  canvas.dispatchEvent(canvasDown);
  expect(gizmo.isDragging).toBe(true);
  expect(host.controls.enabled).toBe(false);
  expect(onDragStart).toHaveBeenCalledExactlyOnceWith([node]);
  expect(canvasDown.defaultPrevented).toBe(true);
  expect(canvasDownstream).not.toHaveBeenCalled();
  canvas.dispatchEvent(event('pointerup'));
});

it('clears handle hover and its cursor over UI, preserving a cursor owned by the host', () => {
  const { canvas, button, cursorFor, hovered, event } = fixture();
  canvas.dispatchEvent(event('pointermove'));
  expect(hovered()).toBe('center');
  expect(cursorFor).toHaveBeenCalledExactlyOnceWith('center');
  expect(canvas.style.cursor).toBe('crosshair');
  cursorFor.mockClear();

  button.dispatchEvent(event('pointermove'));
  expect(hovered()).toBeNull();
  expect(cursorFor).not.toHaveBeenCalled();
  expect(canvas.style.cursor).toBe('');

  canvas.style.cursor = 'wait';
  button.dispatchEvent(event('pointermove'));
  expect(hovered()).toBeNull();
  expect(cursorFor).not.toHaveBeenCalled();
  expect(canvas.style.cursor).toBe('wait');
});

it.each(['button', 'outside'] as const)('continues a canvas drag over UI and outside the canvas, then ends on %s release', release => {
  const { canvas, button, gizmo, host, node, onChange, onDragEnd, rect, x, event } = fixture();
  canvas.dispatchEvent(event('pointerdown'));
  expect(gizmo.isDragging).toBe(true);
  expect(host.controls.enabled).toBe(false);
  const before = node.position.clone();

  button.dispatchEvent(event('pointermove', x + 10));
  expect(node.position.distanceTo(before)).toBeGreaterThan(.01);
  expect(gizmo.isDragging).toBe(true);
  expect(onChange).toHaveBeenCalledOnce();
  const overUI = node.position.clone();

  const outsideX = rect.right + 40;
  document.body.dispatchEvent(event('pointermove', outsideX));
  expect(node.position.distanceTo(overUI)).toBeGreaterThan(.01);
  expect(gizmo.isDragging).toBe(true);
  expect(host.controls.enabled).toBe(false);
  expect(onChange).toHaveBeenCalledTimes(2);
  expect(onDragEnd).not.toHaveBeenCalled();
  const finalPosition = node.position.clone();

  const target = release === 'button' ? button : document.body;
  target.dispatchEvent(event('pointerup', release === 'button' ? x + 10 : outsideX));
  expect(gizmo.isDragging).toBe(false);
  expect(onDragEnd).toHaveBeenCalledExactlyOnceWith([node], true);
  expect(host.controls.enabled).toBe(true);
  expect(node.position.toArray()).toEqual(finalPosition.toArray());
  target.dispatchEvent(event('pointermove', x));
  target.dispatchEvent(event('pointerup', x));
  expect(node.position.toArray()).toEqual(finalPosition.toArray());
  expect(onChange).toHaveBeenCalledTimes(2);
  expect(onDragEnd).toHaveBeenCalledOnce();
});

it('preserves synthetic presses and hover without an Element target', () => {
  const { canvas, gizmo, host, hovered, event } = fixture();
  window.dispatchEvent(event('pointermove'));
  expect(hovered()).toBe('center');
  expect(canvas.style.cursor).toBe('crosshair');
  const down = event('pointerdown'); window.dispatchEvent(down);
  expect(gizmo.isDragging).toBe(true);
  expect(down.defaultPrevented).toBe(true);
  window.dispatchEvent(event('pointerup'));
  expect(gizmo.isDragging).toBe(false);
  expect(host.controls.enabled).toBe(true);
});
