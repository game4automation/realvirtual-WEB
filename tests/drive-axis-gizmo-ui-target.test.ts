// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, PerspectiveCamera, Scene } from 'three';
import { getDriveDragDriver, setDriveDragDriver } from '../src/core/engine/drive-drag-driver';
import { RVDrive, DriveDirection } from '../src/core/engine/rv-drive';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { DriveAxisGizmoPlugin } from '../src/plugins/drive-axis-gizmo-plugin';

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
  const node = new Object3D(); node.name = 'Slider'; scene.add(node);
  const geometry = new BoxGeometry(.2, .2, .2), material = new MeshBasicMaterial();
  node.add(new Mesh(geometry, material));
  const registry = new NodeRegistry(), path = NodeRegistry.computeNodePath(node);
  registry.registerNode(path, node);
  const drive = new RVDrive(node); drive.Direction = DriveDirection.LinearX; drive.initDrive();
  registry.register('Drive', path, drive);
  const previous = getDriveDragDriver();
  const driver = { preview: vi.fn(), release: vi.fn(), cancel: vi.fn() };
  const controls = { enabled: true }, setEnabled = vi.fn();
  const snapshot = { selectedPaths: [path], primaryPath: path };
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const viewer = {
    scene, registry, camera, renderer: { domElement: canvas }, controls,
    showDriveAxisGizmo: true, pointerPickBlocked: false,
    raycastManager: { setEnabled }, selectionManager: { getSnapshot: () => snapshot },
    on(event: string, callback: (data: unknown) => void) {
      let callbacks = listeners.get(event);
      if (!callbacks) { callbacks = new Set(); listeners.set(event, callbacks); }
      callbacks.add(callback);
      return () => { callbacks.delete(callback); };
    },
  };
  const plugin = new DriveAxisGizmoPlugin();
  disposers.push(() => {
    plugin.dispose(); setDriveDragDriver(previous);
    geometry.dispose(); material.dispose(); canvas.remove(); button.remove();
  });
  setDriveDragDriver(driver);
  plugin.init(viewer as never);
  listeners.get('selection-changed')?.forEach(callback => callback(snapshot));
  scene.updateMatrixWorld(true); plugin.onRender(); scene.updateMatrixWorld(true);
  const rect = canvas.getBoundingClientRect();
  const event = (type: string) => new PointerEvent(type, { bubbles: true, cancelable: true,
    pointerId: 1, pointerType: 'mouse', button: 0, buttons: type === 'pointerdown' ? 1 : 0,
    clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2 });
  return { canvas, button, plugin, driver, controls, setEnabled, event };
}

it('leaves a button press above a drive handle untouched', () => {
  const { button, plugin, controls, event } = fixture();
  const downstream = vi.fn(); button.addEventListener('pointerdown', downstream);
  const down = event('pointerdown'), stop = vi.spyOn(down, 'stopImmediatePropagation');
  button.dispatchEvent(down);
  expect(plugin.isEngaged).toBe(false);
  expect(controls.enabled).toBe(true);
  expect(down.defaultPrevented).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  expect(downstream).toHaveBeenCalledOnce();
});

it('still claims a canvas press at the same coordinates on the real handle', () => {
  const { canvas, plugin, controls, event } = fixture();
  const downstream = vi.fn(); canvas.addEventListener('pointerdown', downstream);
  const down = event('pointerdown'), stop = vi.spyOn(down, 'stopImmediatePropagation');
  canvas.dispatchEvent(down);
  expect(plugin.isEngaged).toBe(true);
  expect(controls.enabled).toBe(false);
  expect(down.defaultPrevented).toBe(true);
  expect(stop).toHaveBeenCalledOnce();
  expect(downstream).not.toHaveBeenCalled();
});

it('clears the grab cursor and restores object hover when the pointer moves onto UI', () => {
  const { canvas, button, setEnabled, event } = fixture();
  canvas.dispatchEvent(event('pointermove'));
  expect(canvas.style.cursor).toBe('grab');
  expect(setEnabled).toHaveBeenLastCalledWith(false);
  button.dispatchEvent(event('pointermove'));
  expect(canvas.style.cursor).not.toBe('grab');
  expect(setEnabled).toHaveBeenLastCalledWith(true);
});

it('continues an existing canvas drag through moves and release targeting UI', () => {
  const { canvas, button, plugin, driver, controls, event } = fixture();
  canvas.dispatchEvent(event('pointerdown'));
  expect(plugin.isEngaged).toBe(true);
  const move = event('pointermove'); button.dispatchEvent(move);
  expect(move.defaultPrevented).toBe(true);
  expect(driver.preview).toHaveBeenCalledOnce();
  const up = event('pointerup'); button.dispatchEvent(up);
  expect(up.defaultPrevented).toBe(true);
  expect(driver.release).toHaveBeenCalledOnce();
  expect(plugin.isEngaged).toBe(false);
  expect(controls.enabled).toBe(true);
});

it('preserves synthetic presses without an Element target', () => {
  const { plugin, event } = fixture();
  const down = event('pointerdown'); window.dispatchEvent(down);
  expect(plugin.isEngaged).toBe(true);
  expect(down.defaultPrevented).toBe(true);
});
