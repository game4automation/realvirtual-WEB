// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2585 C. Guards: path-visual-overlay-contract.test.ts,
// robot-path-point-hover.test.tsx, robot-point-busy-ghost.test.tsx (bake-picking 13/15/18).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Box3, Mesh, Raycaster, Sprite, Vector3 } from 'three';
import * as pathColors from '../src/core/engine/rv-path-colors';
import { frame, pathVisualOf, pathVisualWorld, visualOf, type PathWorld } from './helpers/path-visual-world';
import { pointerOverRobotPoint } from './helpers/robot-hover-world';
import { drawnRobotPoints, robotTools } from '../src/core/engine/rv-robot-tools-port';
import type { PathReach } from '../src/core/engine/rv-robot-tools-types';
import { isPickableMesh } from '../src/core/engine/rv-pick-utils';
import { exportPrunePredicate } from '../src/core/editor/rv-asset-glb-export';
const worlds: PathWorld[] = [];
afterEach(() => { worlds.splice(0).forEach(w => w.h.dispose()); vi.unstubAllGlobals(); });
async function setup() {
  const w = await pathVisualWorld(2); worlds.push(w); frame(w);
  return { w, v: visualOf(w) };
}
// Namespace access keeps the red phase a named assertion, rather than a missing-export load error.
const tokens = pathColors as unknown as Record<string, number>;
function look(root: import('three').Object3D) {
  const out: unknown[] = [];
  root.traverse(n => {
    const material = (n as Mesh).material;
    for (const m of material ? Array.isArray(material) ? material : [material] : []) {
      out.push({ color: (m as import('three').MeshBasicMaterial).color?.getHex(), opacity: m.opacity });
    }
  });
  out.push(root.scale.toArray()); return out;
}
// WCAG relative luminance: the dark contour separates both the white fill and blue bubble.
function contrast(a: number, b: number): number {
  const luminance = (hex: number) => {
    const rgb = [hex >> 16 & 255, hex >> 8 & 255, hex & 255].map(channel => {
      const s = channel / 255;
      return s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4;
    });
    return .2126 * rgb[0] + .7152 * rgb[1] + .0722 * rgb[2];
  };
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}

describe('path point bubble (Thomas 05.12., plan-2585 C)', () => {
  it('white numbers use the dark contour for contrast against the blue bubble', () => {
    expect(tokens.PATH_POINT_BUBBLE_TEXT).toBe(0xffffff);
    expect(tokens.PATH_POINT_BUBBLE_TEXT_OUTLINE).toBe(0x081824);
    // White/blue alone is insufficient; the contour gives 18.00:1 / 8.99:1 respectively.
    expect(contrast(tokens.PATH_POINT_BUBBLE_TEXT_OUTLINE, tokens.PATH_POINT_BUBBLE_TEXT)).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens.PATH_POINT_BUBBLE_TEXT_OUTLINE, tokens.PATH_POINT_BUBBLE)).toBeGreaterThanOrEqual(4.5);
  });

  it('C1: number is centered inside the bubble, not beside the triad', async () => {
    const { w, v } = await setup();
    const marker = v.markers[0].root, label = v.labels[0].root;
    const centre = marker.getWorldPosition(new Vector3());
    const labelCentre = label.getWorldPosition(new Vector3());
    expect(labelCentre.distanceTo(centre), 'C1: number must be IN the bubble').toBeLessThan(1e-6);
    expect((label as Sprite).material.map).toBeTruthy();
    expect(tokens.PATH_POINT_BUBBLE, 'C: shared bubble color token').toBeTypeOf('number');
    expect(JSON.stringify(look(marker))).toContain(String(tokens.PATH_POINT_BUBBLE));
  }, 180_000);
  it('the real canvas draws white fill and the configured dark contour, with no redraw on unchanged frames', async () => {
    const { w, v } = await setup();
    const sprite = v.labels[0].root as Sprite, texture = sprite.material.map!;
    const canvas = texture.image as HTMLCanvasElement, ctx = canvas.getContext('2d')!;
    expect(ctx.fillStyle).toBe('#ffffff');
    expect(ctx.strokeStyle).toBe('#081824');
    const wpp = pathVisualOf(w).triads.wpp[0];
    const contourPx = () => {
      const current = sprite.material.map!.image as HTMLCanvasElement;
      return current.getContext('2d')!.lineWidth / 2 * sprite.scale.y / current.height / wpp;
    };
    expect(contourPx()).toBeCloseTo(1.25, 2);
    const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const contains = (hex: number) => {
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] === (hex >> 16 & 255) && pixels[i + 1] === (hex >> 8 & 255)
          && pixels[i + 2] === (hex & 255) && pixels[i + 3] === 255) return true;
      }
      return false;
    };
    expect(contains(tokens.PATH_POINT_BUBBLE_TEXT)).toBe(true);
    expect(contains(tokens.PATH_POINT_BUBBLE_TEXT_OUTLINE)).toBe(true);
    const stroke = vi.spyOn(ctx, 'strokeText');
    try {
      frame(w); frame(w);
      expect(sprite.material.map).toBe(texture);
      expect(stroke).not.toHaveBeenCalled();
    } finally { stroke.mockRestore(); }
    // Text updates retain the contour and its screen thickness even when the number must shrink.
    v.labels[0].update({ text: '888' }); frame(w);
    expect(contourPx()).toBeCloseTo(1.25, 2);
    expect(Math.hypot(sprite.scale.x, sprite.scale.y) / wpp).toBeCloseTo(tokens.PATH_POINT_BUBBLE_PX, 2);
  }, 180_000);
  it('C2: visible bubble stays 18–20 px while zooming out, independently of the hit area', async () => {
    const { w, v } = await setup();
    const diameter = tokens.PATH_POINT_BUBBLE_PX;
    expect(diameter).toBeGreaterThanOrEqual(18);
    expect(diameter).toBeLessThanOrEqual(20);
    expect(tokens.PATH_POINT_BUBBLE_LABEL_PX).toBe(10); // 23% smaller than the former 13 px.
    const marker = v.markers[0].root, centre = marker.getWorldPosition(new Vector3());
    const height = w.viewer.renderer.domElement.getBoundingClientRect().height;
    for (const distance of [3, 30, 300]) {
      w.viewer.camera.position.copy(centre).add(new Vector3(0, 0, distance)); w.viewer.camera.lookAt(centre); frame(w);
      const box = new Box3().setFromObject(marker), size = box.getSize(new Vector3());
      const a = centre.clone().project(w.viewer.camera);
      const b = centre.clone().add(new Vector3(0, size.y / 2, 0)).project(w.viewer.camera);
      expect(Math.abs(b.y - a.y) * height, `C2: diameter at distance ${distance}`).toBeCloseTo(diameter, 0);
    }
  }, 180_000);
  it('C3: selection and hover each change the visible bubble color or size', async () => {
    const { w, v } = await setup(), marker = v.markers[0].root;
    const normal = look(marker);
    w.viewer.selectionManager.select(w.viewer.registry!.getPathForNode(v.targetNodes[0])!); frame(w);
    expect(look(marker), 'C3: selected bubble differs visibly from normal').not.toEqual(normal);
    w.viewer.selectionManager.clear(); frame(w);
    await pointerOverRobotPoint(w.viewer, marker.getWorldPosition(new Vector3())); frame(w);
    expect(look(marker), 'C3: hovered bubble differs visibly from normal').not.toEqual(normal);
  }, 180_000);
  it('keeps an unreachable bubble red through hover and selection, with an amber selection ring', async () => {
    const { w, v } = await setup(), marker = v.markers[0].root;
    const { reach } = v as typeof v & { reach: PathReach[] };
    const bubble = (color: number) => expect(look(marker)).toContainEqual({ color, opacity: 1 });
    const red = pathColors.PATH_REACH_COLOR.unreachable;
    // Change only the visualizer cache, leaving the pose and camera fixed.
    reach[0] = 'unreachable'; frame(w); bubble(red);
    marker.userData._pathPointHovered = true; frame(w); bubble(red);
    reach[0] = 'reachable'; frame(w); bubble(pathColors.PATH_POINT_BUBBLE_HOVER);
    reach[0] = 'unreachable'; marker.userData._pathPointHovered = false;
    w.viewer.selectionManager.select(w.viewer.registry!.getPathForNode(v.targetNodes[0])!);
    frame(w); bubble(red);
    const ring = pathVisualOf(w).ring;
    expect(ring.count).toBe(1);
    const rgb = ring.line.geometry.attributes.instanceColorStart;
    expect(rgb.getX(0)).toBeCloseTo(1);
    expect(rgb.getY(0)).toBeCloseTo(0.8);
    expect(rgb.getZ(0)).toBeCloseTo(0);
    reach[0] = 'reachable'; frame(w); bubble(pathColors.PATH_RING_COLOR);
    w.viewer.selectionManager.clear(); frame(w); bubble(pathColors.PATH_POINT_BUBBLE);
  }, 180_000);
  it('C4: bubble and number stay out of content and geometry picks; existing handle still picks', async () => {
    const { w, v } = await setup(), marker = v.markers[0].root;
    for (const root of [marker, v.labels[0].root]) {
      expect(exportPrunePredicate(root)).toBe(true);
      root.traverse(n => {
        expect(isPickableMesh(n as Mesh)).toBe(false);
        expect(n.userData.realvirtual).toBeUndefined();
        const hits: unknown[] = []; n.raycast(new Raycaster(), hits as never); expect(hits).toEqual([]);
      });
    }
    const { x, y } = await pointerOverRobotPoint(w.viewer, marker.getWorldPosition(new Vector3()));
    expect(robotTools.current!.pointMarkers.pick({ clientX: x, clientY: y })).toBe(v.targetNodes[0]);
    expect(tokens.PATH_POINT_PICK_MIN_PX).toBeGreaterThanOrEqual(24);
    expect(2 * tokens.PATH_POINT_PICK_RADIUS_PX).toBeGreaterThanOrEqual(tokens.PATH_POINT_PICK_MIN_PX);
    expect(tokens.PATH_POINT_PICK_MIN_PX).toBeGreaterThan(tokens.PATH_POINT_BUBBLE_PX);
    expect(robotTools.current!.pointMarkers.pick({ clientX: x + tokens.PATH_POINT_PICK_MIN_PX / 2 - 1, clientY: y })).toBe(v.targetNodes[0]);
    expect([...drawnRobotPoints.keys()].filter(h => h.root === marker)).toHaveLength(1);
    const aux = (w.viewer.raycastManager as unknown as { _auxTargets: import('three').Object3D[] })._auxTargets;
    expect(aux).not.toContain(marker); expect(aux).not.toContain(v.labels[0].root);
  }, 180_000);
});
