// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CylinderGeometry, Mesh, PerspectiveCamera, Scene, Vector3 } from 'three';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { RVHighlightManager } from '../src/core/engine/rv-highlight-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { PickBackend } from '../src/core/engine/rv-pick-backend';
import { RaycastManager } from '../src/core/engine/rv-raycast-manager';
import { SelectionManager } from '../src/core/engine/rv-selection-manager';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { ContextMenuLayer } from '../src/core/hmi/ContextMenuLayer';
import { ContextMenuStore } from '../src/core/hmi/context-menu-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSelectionCommandsRegistered } from '../src/core/hmi/selection-commands';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import type { RVViewer } from '../src/core/rv-viewer';
import { BootController } from '../src/core/viewer/rv-viewer-boot';
import { activate } from '../src/features/select-other.body';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { bakeAndPlace, group, uberBakeGeometry, uberMesh, withComponent } from './fixtures/bake-fixture';

const part = 'TestCylinderPart', action = 'TestCylinderAction';
registerComponentSchema(part, {}, { pick: 'select' });
registerComponentSchema(action, {}, { pick: 'action' });
const point = { clientX: 120, clientY: 110 };
const releases: Array<() => void> = [];
beforeEach(() => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['selection.selectOther']);
  ensureSelectionCommandsRegistered();
});
afterEach(() => {
  cleanup();
  for (const release of releases.splice(0).reverse()) release();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Exercise the canvas listeners, baked owner lookup, overlay pool and command dispatch
// together. The fixture has no GPU renderer or navigation controller.
async function cylinder(front: 'select' | 'blocker' | 'action' = 'select') {
  const scene = new Scene(), bake = new BakeRegistry(), uber = new RVUberMaterial(false);
  const root = group('Cylinder');
  const shell = group('Cylinder_Body');
  if (front !== 'blocker') withComponent(shell, front === 'action' ? action : part);
  function shape(radius: number) {
    const mesh = new Mesh(uberBakeGeometry(new CylinderGeometry(radius, radius, 2, 32)), uber);
    mesh.userData._rvUberBaked = true;
    return mesh;
  }
  root.add(shell.add(shape(1)));
  root.add(withComponent(group('Piston_Rod'), part).add(shape(0.35)));
  root.add(withComponent(group('Base'), part).add(uberMesh(uber, 'Plate', [3, 0, 0])));
  const placed = await bakeAndPlace(root, bake, { uber, survives: n => n.name === 'Cylinder_Body' });
  scene.add(placed.template);
  scene.updateMatrixWorld(true);
  const registry = new NodeRegistry();
  placed.template.traverse(node => {
    const path = NodeRegistry.computeNodePath(node);
    registry.registerNode(path, node);
    for (const type of [part, action]) {
      if (node.userData.realvirtual?.[type]) registry.register(type, path, {});
    }
  });
  const body = placed.node('Cylinder_Body'), rod = placed.node('Piston_Rod');
  const rodPath = registry.getPathForNode(rod)!;
  const camera = new PerspectiveCamera(40, 1, 0.01, 100);
  camera.position.set(0.03, 0.04, 10);
  camera.updateMatrixWorld(true);
  const canvas = document.createElement('canvas');
  document.body.appendChild(canvas);
  canvas.getBoundingClientRect = () => new DOMRect(20, 10, 200, 200);
  const highlighter = new RVHighlightManager(scene);
  highlighter.setChunkSource(bake);
  const highlight = vi.spyOn(highlighter, 'highlight');
  const picker = new RaycastManager({ domElement: canvas }, () => camera, scene, registry, highlighter, { emit() {} });
  picker.addBackend(new PickBackend(bake));
  picker.enableHoverType(part, true);
  picker.enableHoverType(action, true);
  const pickAll = vi.spyOn(picker, 'pickAll');
  const menu = new ContextMenuStore(), selection = new SelectionManager();
  const condition = vi.fn(() => true);
  menu.register({ pluginId: 'normal', items: [{ id: 'focus', label: 'Focus', order: 1, condition }] });
  let owner: RVViewerPlugin | undefined;
  const abort = new AbortController();
  const host = {
    registry, contextMenu: menu, raycastManager: picker, highlighter, selectionManager: selection,
    renderer: { domElement: canvas }, keyboardScope: canvas, modes: { activeMode: 'hmi' },
    userActivity: { markUserInput() {} }, emit() {}, getPlugin: () => undefined,
    use: (plugin: RVViewerPlugin) => { owner = plugin; },
    _domAbort: abort, _raycastForRVNode: (e: MouseEvent) => picker.raycastForRVNode(e),
    _openContextMenuFromEvent: (e: MouseEvent) => boot._openContextMenuFromEvent(e),
    _handleLongPress: (e: PointerEvent) => boot._handleLongPress(e),
    cancelLongPress: () => boot._cancelLongPress(),
    _visibilityHandler: () => {}, _activityKeyHandler: () => {}, _isolateEscapeHandler: () => {},
  };
  const viewer = host as unknown as RVViewer;
  const boot = new BootController(viewer);
  boot._bindCanvasEvents(canvas);
  selection.init(viewer);
  selection.select(registry.getPathForNode(placed.node('Base'))!);
  const previous = selection.getSnapshot();
  activate(viewer);
  releases.push(() => {
    boot._cancelLongPress();
    abort.abort();
    document.removeEventListener('visibilitychange', host._visibilityHandler);
    document.removeEventListener('keydown', host._activityKeyHandler, true);
    document.removeEventListener('keydown', host._isolateEscapeHandler, true);
    owner?.dispose?.();
    selection.dispose();
    picker.dispose();
    highlighter.dispose();
    placed.baked.retired = true;
    bake.release(placed.instance);
    uber.dispose();
    canvas.remove();
  });
  render(createElement(RVViewerProvider, { value: viewer }, createElement(ContextMenuLayer)));
  const rightClick = () => fireEvent.contextMenu(canvas, { ...point, button: 2 });
  const longPress = async () => {
    fireEvent.pointerDown(canvas, { ...point, pointerType: 'touch', button: 0 });
    await screen.findByText('Select other', {}, { timeout: 2000 });
    fireEvent.pointerUp(canvas, { ...point, pointerType: 'touch', button: 0 });
  };
  const showRod = async () => {
    fireEvent.mouseOver(await screen.findByText('Select other'));
    return screen.findByRole('menuitem', { name: /Piston_Rod/ });
  };
  return { body, rod, rodPath, picker, highlighter, highlight, selection, previous, menu, condition,
    pickAll, viewer, owner, rightClick, longPress, showRod };
}

describe('Select other on the canvas', () => {
  it('enumerates once, restores the cover on leave and selects only on command dispatch', { timeout: 30000 }, async () => {
    const f = await cylinder();
    const execute = vi.spyOn(commandRegistry, 'execute');
    f.rightClick();
    const row = await f.showRod();
    expect(row.textContent).toMatch(/2 · Piston_Rod · TestCylinderPart · [0-9.]+ m/);
    fireEvent.mouseOver(row);
    expect(f.highlight).toHaveBeenLastCalledWith(f.rod, false, expect.objectContaining({ visual: 'overlay' }));
    expect(f.highlighter.isActive).toBe(true);
    expect(f.highlighter.isSelectionActive).toBe(true);
    expect(f.picker.holdHover).toBe(true);
    f.picker.updateFromXRController(new Vector3(0, 0, 10), new Vector3(0, 0, -1));
    expect(f.picker.hoveredNode).toBeNull();
    fireEvent.mouseOut(row);
    expect(f.highlight).toHaveBeenLastCalledWith(f.body, false, { includeChildDrives: false });
    expect(f.picker.hoverPreviewActive).toBe(false);
    fireEvent.mouseOver(row);
    expect(f.selection.getSnapshot()).toBe(f.previous);
    fireEvent.click(row);
    expect(execute).toHaveBeenCalledWith('selection.select', { path: f.rodPath }, expect.objectContaining({ origin: 'ui' }));
    await waitFor(() => expect(f.selection.getSnapshot().primaryNode).toBe(f.rod), { timeout: 10000 });
    expect(f.pickAll).toHaveBeenCalledOnce();
    expect(f.menu.getSnapshot().open).toBe(false);
    expect(f.highlighter.isActive).toBe(false);
    expect(f.picker.holdHover).toBe(false);
  });

  it.each(['rightClick', 'longPress'] as const)('opens only the candidate contribution through an unowned shell on %s', async gesture => {
    const f = await cylinder('blocker');
    await f[gesture]();
    expect(f.menu.getSnapshot().items.map(i => i.id)).toEqual(['select-other']);
    expect(f.condition).not.toHaveBeenCalled();
    const row = await f.showRod();
    expect(f.pickAll).toHaveBeenCalledOnce();
    fireEvent.mouseOver(row);
    expect(f.highlighter.isActive).toBe(true);
    fireEvent.mouseOut(row);
    expect(f.highlighter.isActive).toBe(false);
    expect(f.selection.getSnapshot()).toBe(f.previous);
  });

  it('keeps the normal menu on long-press and offers the only part behind an action', async () => {
    const f = await cylinder('action');
    await f.longPress();
    expect(f.menu.getSnapshot().target?.node).toBe(f.body);
    expect(f.menu.getSnapshot().items.map(i => i.id)).toEqual(['focus', 'select-other']);
    expect((await f.showRod()).textContent).toMatch(/^1 · Piston_Rod/);
    expect(f.selection.getSnapshot()).toBe(f.previous);
    expect(f.pickAll).toHaveBeenCalledOnce();
  });

  it.each(['ArrowRight', 'Enter'])('moves focus with %s and closes one level per Escape', async key => {
    const f = await cylinder();
    f.rightClick();
    const parent = await screen.findByRole('menuitem', { name: /Select other/ });
    parent.focus();
    fireEvent.keyDown(parent, { key });
    const first = await screen.findByRole('menuitem', { name: /Cylinder_Body/ });
    await waitFor(() => expect(document.activeElement).toBe(first));
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    const row = screen.getByRole('menuitem', { name: /Piston_Rod/ });
    expect(document.activeElement).toBe(row);
    expect(f.picker.hoverPreviewActive).toBe(true);
    fireEvent.keyDown(row, { key: 'Escape' });
    expect(document.activeElement).toBe(parent);
    expect(screen.queryByText(/Piston_Rod/)).toBeNull();
    expect(f.menu.getSnapshot().open).toBe(true);
    expect(f.highlight).toHaveBeenLastCalledWith(f.body, false, { includeChildDrives: false });
    fireEvent.keyDown(parent, { key: 'Escape' });
    expect(f.menu.getSnapshot().open).toBe(false);
    expect(f.highlighter.isActive).toBe(false);
    expect(f.selection.getSnapshot()).toBe(f.previous);
  });

  it('previews the hovered row ahead of focus and falls back to the focused row on leave', async () => {
    const f = await cylinder();
    f.rightClick();
    const rod = await f.showRod();
    const body = screen.getByRole('menuitem', { name: /Cylinder_Body/ });
    const overlay = (node: typeof f.rod) => {
      expect(f.picker.hoverPreviewActive).toBe(true);
      expect(f.highlight).toHaveBeenLastCalledWith(node, false, expect.objectContaining({ visual: 'overlay' }));
    };
    body.focus();
    overlay(f.body);
    fireEvent.mouseOver(rod);
    overlay(f.rod);
    fireEvent.mouseOut(rod);
    overlay(f.body);
    fireEvent.mouseOver(body);
    fireEvent.keyDown(body, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(rod);
    overlay(f.body);
    fireEvent.mouseOut(body);
    overlay(f.rod);
    fireEvent.mouseOver(rod);
    rod.blur();
    overlay(f.rod);
    fireEvent.mouseOut(rod);
    expect(f.picker.hoverPreviewActive).toBe(false);
    expect(f.highlight).toHaveBeenLastCalledWith(f.body, false, { includeChildDrives: false });
  });

  it('closes only the hovered submenu when focus is still in the parent', async () => {
    const f = await cylinder();
    f.rightClick();
    const parent = await screen.findByRole('menuitem', { name: /Select other/ });
    parent.focus();
    fireEvent.mouseOver(await f.showRod());
    fireEvent.keyDown(parent, { key: 'Escape' });
    expect(screen.queryByText(/Piston_Rod/)).toBeNull();
    expect(f.menu.getSnapshot().open).toBe(true);
    expect(f.picker.hoverPreviewActive).toBe(false);
    expect(f.highlight).toHaveBeenLastCalledWith(f.body, false, { includeChildDrives: false });
  });

  it.each(['outside', 'model change', 'dispose'])('releases the preview on %s', async exit => {
    const f = await cylinder();
    f.rightClick();
    fireEvent.mouseOver(await f.showRod());
    expect(f.picker.hoverPreviewActive).toBe(true);
    if (exit === 'outside') fireEvent.click(document.querySelector('.MuiBackdrop-root')!);
    else act(() => {
      if (exit === 'dispose') f.owner!.dispose!();
      else f.owner!.onModelCleared!(f.viewer);
    });
    expect(f.menu.getSnapshot().open).toBe(false);
    expect(f.picker.hoverPreviewActive).toBe(false);
    expect(f.picker.holdHover).toBe(false);
    expect(f.highlighter.isActive).toBe(false);
    expect(f.selection.getSnapshot()).toBe(f.previous);
    if (exit === 'dispose') expect(f.menu.wantsPickCandidates).toBe(false);
  });

  it('never enumerates on hierarchy opens or with the gate closed', async () => {
    const f = await cylinder();
    act(() => { f.menu.open({ x: 10, y: 20 }, { path: f.rodPath, node: f.rod, types: [part], extras: {} }); });
    expect(f.menu.getSnapshot().items.map(i => i.id)).toEqual(['focus']);
    act(() => f.menu.close());
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    f.rightClick();
    expect(f.menu.getSnapshot().target?.pickCandidates).toBeUndefined();
    expect(f.menu.getSnapshot().items.map(i => i.id)).toEqual(['focus']);
    expect(f.pickAll).not.toHaveBeenCalled();
  });

  it('leaves a blocked ray without a menu or enumeration when unreleased', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const f = await cylinder('blocker');
    const fallback = vi.spyOn(f.menu, 'openCandidates');
    f.rightClick();
    expect(f.menu.getSnapshot().open).toBe(false);
    expect(fallback).not.toHaveBeenCalled();
    expect(f.pickAll).not.toHaveBeenCalled();
  });
});
