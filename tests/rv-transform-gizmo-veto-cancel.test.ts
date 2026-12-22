// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2516 Phase 2 (9.5) — additive seams on the shared TransformGizmo the
 * point editor needs: a drag veto (`canDrag`), a hover-cursor hook
 * (`cursorFor`), larger pickers (`pickerScale`), a tint (`setTint`) and ONE
 * cancel path (`cancelDrag`, `onDragCancel`) for Escape, pointercancel, lost
 * capture and detach — opt-in, so existing users (Jog, asset editor) keep their
 * behaviour exactly.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Color, Mesh, MeshBasicMaterial, Object3D, PerspectiveCamera, Scene, type CylinderGeometry } from 'three';
import { TransformGizmo, type TransformGizmoCallbacks, type TransformGizmoHost } from '../src/core/engine/rv-transform-gizmo';

const disposers: Array<() => void> = [];
afterEach(() => { for (const d of disposers.splice(0)) d(); });

function setup(callbacks: TransformGizmoCallbacks = {}) {
  const scene = new Scene();
  const camera = new PerspectiveCamera(50, 1, 0.01, 100); camera.position.set(0, 0, 10); camera.updateMatrixWorld(true);
  const canvas = document.createElement('canvas');
  Object.defineProperty(canvas, 'getBoundingClientRect', { value: () => new DOMRect(0, 0, 400, 400) });
  const host: TransformGizmoHost = { camera, renderer: { domElement: canvas }, scene, controls: { enabled: true },
    markRenderDirty: vi.fn(), markShadowsDirty: vi.fn() };
  const g = new TransformGizmo(host, callbacks); disposers.push(() => g.dispose());
  const node = new Object3D(); new Scene().add(node); node.updateMatrixWorld(true);
  g.attach([node]); g.update();
  return { g, host, node, canvas, scene };
}
const pointer = (type: string, x = 200, y = 200) => new PointerEvent(type, { pointerId: 7, button: 0, clientX: x, clientY: y, bubbles: true, cancelable: true });
const press = (x = 200) => { const e = pointer('pointerdown', x); window.dispatchEvent(e); return e; };

describe('TransformGizmo plan-2516 seams', () => {
  it('canDrag=false vetoes the drag on a handle; the press is still claimed', () => {
    const onDragStart = vi.fn();
    const canDrag = vi.fn(() => false);
    const { g, host } = setup({ canDrag, onDragStart });
    const e = press();
    expect(canDrag).toHaveBeenCalledTimes(1);
    expect(g.isDragging).toBe(false); expect(onDragStart).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(true); expect(host.controls.enabled).toBe(true);
  });

  it('canDrag=true (or absent) drags as before', () => {
    const { g } = setup({ canDrag: () => true });
    press(); expect(g.isDragging).toBe(true);
    window.dispatchEvent(pointer('pointerup'));
  });

  it('cursorFor decides the hover cursor; null keeps the default', () => {
    const seen: string[] = [];
    const { canvas } = setup({ cursorFor: h => { seen.push(h); return 'not-allowed'; } });
    window.dispatchEvent(pointer('pointermove')); expect(canvas.style.cursor).toBe('not-allowed'); expect(seen.length).toBeGreaterThan(0);
    const b = setup({ cursorFor: () => null });
    window.dispatchEvent(pointer('pointermove')); expect(b.canvas.style.cursor).toBe('move');
  });

  it('pickerScale makes the invisible pickers larger, the visible handles stay', () => {
    const radius = (s: Scene) => {
      let r = 0;
      s.traverse(o => { if (o.userData.gizmoHandle === 'x') r = ((o as Mesh).geometry as CylinderGeometry).parameters.radiusTop; });
      return r;
    };
    const plain = setup(), fat = new TransformGizmo(plain.host, { pickerScale: 2 }); disposers.push(() => fat.dispose());
    const other = new Scene(); const fatHost = { ...plain.host, scene: other };
    const fat2 = new TransformGizmo(fatHost, { pickerScale: 2 }); disposers.push(() => fat2.dispose());
    fat2.attach([plain.node]);
    expect(radius(other)).toBeCloseTo(radius(plain.scene) * 2, 9);
  });

  it.each([
    ['escape', () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))],
    ['pointercancel', () => window.dispatchEvent(pointer('pointercancel', 260))],
    ['lostpointercapture', () => window.dispatchEvent(pointer('lostpointercapture', 260))],
  ] as const)('%s cancels: pose back to the start, onDragCancel instead of onDragEnd', (reason, trigger) => {
    const onDragEnd = vi.fn(), onDragCancel = vi.fn();
    const { g, node, host } = setup({ onDragEnd, onDragCancel });
    press(); window.dispatchEvent(pointer('pointermove', 260));
    expect(node.position.length()).toBeGreaterThan(0.01);
    trigger();
    expect(g.isDragging).toBe(false);
    expect(node.position.length()).toBeLessThan(1e-12);
    expect(onDragCancel).toHaveBeenCalledWith([node], reason); expect(onDragEnd).not.toHaveBeenCalled();
    expect(host.controls.enabled).toBe(true);
  });

  it('detach and dispose during a drag cancel the same way', () => {
    const onDragCancel = vi.fn();
    const a = setup({ onDragCancel });
    press(); window.dispatchEvent(pointer('pointermove', 260)); a.g.detach();
    expect(a.node.position.length()).toBeLessThan(1e-12); expect(onDragCancel).toHaveBeenCalledWith([a.node], 'detach');
    const b = setup({ onDragCancel });
    press(); window.dispatchEvent(pointer('pointermove', 260)); b.g.dispose();
    expect(b.node.position.length()).toBeLessThan(1e-12); expect(onDragCancel).toHaveBeenLastCalledWith([b.node], 'dispose');
  });

  it('cancelDrag(reason) is public; without onDragCancel existing users keep the old detach behaviour', () => {
    const onDragCancel = vi.fn();
    const a = setup({ onDragCancel });
    press(); window.dispatchEvent(pointer('pointermove', 260)); a.g.cancelDrag('selection');
    expect(onDragCancel).toHaveBeenCalledWith([a.node], 'selection'); expect(a.node.position.length()).toBeLessThan(1e-12);
    const legacy = setup();
    press(); window.dispatchEvent(pointer('pointermove', 260)); legacy.g.detach();
    expect(legacy.node.position.length()).toBeGreaterThan(0.01); // unchanged: the node stays where it was dragged
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  });

  it('setTint colours every handle; null restores the axis colours', () => {
    const { g, scene } = setup();
    const colours = () => { const out: string[] = []; scene.traverse(o => { const m = (o as Mesh).material as MeshBasicMaterial | undefined;
      if ((o as Mesh).isMesh && m && m.opacity !== 0) out.push(m.color.getHexString()); }); return out; };
    const before = colours();
    g.setTint(0xff0000);
    expect(colours().every(c => c === new Color(0xff0000).getHexString())).toBe(true);
    g.setTint(null);
    expect(colours()).toEqual(before);
  });
});
