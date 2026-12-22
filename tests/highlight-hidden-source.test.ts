// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * A highlighted part that is hidden AFTER its highlight was built must not leave the
 * overlay fill/edges behind (Thomas 28.11., UR10e "Hide Enclosure": selected enclosure,
 * operator-panel switch hides it, the blue selection overlay kept drawing the frame).
 *
 * Guards bake-picking 9 (hide with `.visible`, the overlay follows that chain) and 18
 * (highlights never touch the source: the source's own visibility is only read).
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, Scene, type Object3D } from 'three';
import { RVHighlightManager } from '../src/core/engine/rv-highlight-manager';

function overlays(scene: Scene): Object3D[] {
  const out: Object3D[] = [];
  scene.traverse(o => { if (o.userData?._highlightOverlay && o.parent) out.push(o); });
  return out;
}

function drawn(o: Object3D): boolean {
  for (let n: Object3D | null = o; n; n = n.parent) if (!n.visible) return false;
  return true;
}

describe('highlight overlay follows the visibility of its source', () => {
  let scene: Scene;
  let mgr: RVHighlightManager;
  let enclosure: Group;
  let frame: Mesh;

  beforeEach(() => {
    scene = new Scene();
    mgr = new RVHighlightManager(scene);
    enclosure = new Group(); enclosure.name = 'Enclosure';
    frame = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial()); frame.name = 'Frame';
    enclosure.add(frame);
    scene.add(enclosure);
  });

  it('selected → hidden (ancestor .visible=false) → no overlay pair drawn; shown again → drawn', () => {
    mgr.highlightSelection([enclosure]);
    const built = overlays(scene);
    expect(built.length).toBeGreaterThan(0);
    expect(built.every(drawn)).toBe(true);

    enclosure.visible = false; // what WebVisibility does (bake-picking 9)
    mgr.update();
    expect(overlays(scene).some(drawn)).toBe(false);
    expect(frame.visible).toBe(true); // the source itself is never written (bake-picking 18)

    enclosure.visible = true;
    mgr.update();
    expect(overlays(scene).length).toBeGreaterThan(0);
    expect(overlays(scene).every(drawn)).toBe(true);
  });

  it('hover → the hovered mesh itself hidden → its tracked overlay is not drawn', () => {
    mgr.highlight(enclosure, true);
    expect(overlays(scene).some(drawn)).toBe(true);
    frame.visible = false;
    mgr.update();
    expect(overlays(scene).some(drawn)).toBe(false);
  });
});
