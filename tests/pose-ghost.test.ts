// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2585 9.15 (F11): `RVPoseGhost` (rv-pose-ghost.ts) - the ONE ghost of robot points and
 * mechanism points. A pose source (rigid bodies + their world poses) is drawn with the robot
 * ghost's exact look: clones in the depth-tested main pass on `NO_AO_LAYER` (the plugins 8
 * exception of the robot ghost), never pickable, never baked or exported, no component or
 * identity data on the clones (node-identity 6, bake-picking 13/18), one visible ghost per scene
 * - shared with `RVRobotGhost` - and dispose releases clones and materials but never the shared
 * geometry.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial, Object3D, Quaternion, Scene, Vector3 } from 'three';
import { RVPoseGhost, type GhostPoseSource } from '../src/core/engine/rv-pose-ghost';
import { RVRobotGhost, ROBOT_GHOST_OPACITY, ROBOT_GHOST_REACHABLE_COLOR, ROBOT_GHOST_REPLAY_COLOR } from '../src/core/engine/rv-robot-ghost';
import { NO_AO_LAYER } from '../src/core/engine/rv-constants';
import { isPickableMesh } from '../src/core/engine/rv-pick-utils';
import { exportPrunePredicate } from '../src/core/editor/rv-asset-glb-export';

const ghosts: RVPoseGhost[] = [];
afterEach(() => { ghosts.splice(0).forEach(g => g.dispose()); });

/** Two rigid bodies: a platform with a child mesh, and a rod. */
function bodies() {
  const scene = new Scene(), asset = new Group(); scene.add(asset);
  const platform = new Group(); platform.name = 'Platform'; platform.position.set(.1, .2, .3);
  const plate = new Mesh(new BoxGeometry(.1, .01, .1), new MeshStandardMaterial()); plate.name = 'Plate'; plate.position.set(0, -.02, 0);
  plate.userData.realvirtual = { Drive: { Speed: 1 } };
  platform.add(plate);
  const rod = new Mesh(new BoxGeometry(.01, .2, .01), new MeshStandardMaterial()); rod.name = 'Rod'; rod.position.set(-.1, .3, 0);
  asset.add(platform, rod); scene.updateMatrixWorld(true);
  const poses = [new Matrix4().makeTranslation(.4, .1, 0), new Matrix4().compose(new Vector3(0, .5, .1),
    new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), .5), new Vector3(1, 1, 1))];
  let revision = 1;
  const source: GhostPoseSource = {
    links: () => [platform, rod],
    pose: (i, out) => { out.copy(poses[i]); return true; },
    revision: () => revision,
  };
  return { scene, platform, plate, rod, poses, source, bump: () => { revision++; } };
}
const make = (scene: Object3D) => { const g = new RVPoseGhost(scene); ghosts.push(g); return g; };
const meshesOf = (root: Object3D) => { const out: Mesh[] = []; root.traverse(n => { if ((n as Mesh).isMesh) out.push(n as Mesh); }); return out; };

describe('RVPoseGhost (plan-2585 9.15)', () => {
  it('A5: preserves hidden ancestors at creation and on updates', () => {
    const w = bodies(), hidden = new Group(); hidden.visible = false;
    w.platform.add(hidden); hidden.add(w.plate); w.scene.updateMatrixWorld(true);
    const ghost = make(w.scene); ghost.showPoses(w.source);
    const effective = () => {
      const clone = meshesOf(ghost.root).find(m => m.name === 'Plate');
      if (!clone) return false;
      for (let n: Object3D | null = clone; n; n = n.parent) if (!n.visible) return false;
      return true;
    };
    expect(effective(), 'A5: mesh below hiddenGroup must stay invisible').toBe(false);
    hidden.visible = true; ghost.update();
    expect(effective()).toBe(true);
    hidden.visible = false; ghost.update();
    expect(effective(), 'A5: visibility changes propagate without a revision bump').toBe(false);
  });

  it('draws every body at its pose with the robot ghost look, in the depth-tested main pass', () => {
    const w = bodies(), ghost = make(w.scene);
    expect(ghost.showPoses(w.source)).toBe(true);
    expect(ghost.state).toBe('reachable');
    expect(ghost.root.parent).toBe(w.scene); expect(ghost.root.visible).toBe(true);
    const clones = meshesOf(ghost.root);
    expect(clones.map(m => m.name).sort()).toEqual(['Plate', 'Rod']);
    w.scene.updateMatrixWorld(true);
    const plate = clones.find(m => m.name === 'Plate')!, rod = clones.find(m => m.name === 'Rod')!;
    // Body i at pose(i), its own children at their authored offset from the body.
    const platePose = w.poses[0].clone().multiply(w.platform.matrixWorld.clone().invert().multiply(w.plate.matrixWorld));
    plate.matrixWorld.elements.forEach((v, k) => expect(v).toBeCloseTo(platePose.elements[k], 9));
    rod.matrixWorld.elements.forEach((v, k) => expect(v).toBeCloseTo(w.poses[1].elements[k], 9));
    for (const m of clones) {
      const material = m.material as MeshBasicMaterial;
      expect(material.color.getHex()).toBe(ROBOT_GHOST_REACHABLE_COLOR);
      expect(material.opacity).toBe(ROBOT_GHOST_OPACITY);
      expect(material.depthTest).toBe(true); expect(material.depthWrite).toBe(false);
      expect(m.layers.mask).toBe(1 << NO_AO_LAYER);
      expect(m.renderOrder).toBe(9996);
      expect(isPickableMesh(m)).toBe(false);
      expect(m.userData.realvirtual).toBeUndefined();
      const hits: unknown[] = []; m.raycast({} as never, hits as never); expect(hits).toEqual([]);
    }
    // Shared geometry, own material; never exported.
    expect(plate.geometry).toBe(w.plate.geometry);
    expect(exportPrunePredicate(ghost.root)).toBe(true);
    // The real bodies did not move.
    expect(w.platform.position.toArray()).toEqual([.1, .2, .3]);
    ghost.showPoses(w.source, 'replay');
    expect((plate.material as MeshBasicMaterial).color.getHex()).toBe(ROBOT_GHOST_REPLAY_COLOR);
  });

  it('a body without a pose is hidden; a new revision rebuilds the clones', () => {
    const w = bodies(), ghost = make(w.scene);
    let placed = true;
    const source: GhostPoseSource = { ...w.source, pose: (i, out) => i === 1 && !placed ? false : w.source.pose(i, out) };
    ghost.showPoses(source);
    const before = meshesOf(ghost.root).find(m => m.name === 'Rod')!;
    placed = false; ghost.update();
    expect(before.parent!.visible).toBe(false);
    w.bump(); ghost.showPoses(source);
    expect(meshesOf(ghost.root).find(m => m.name === 'Rod')).not.toBe(before);
  });

  it('one visible ghost per scene, shared with the robot ghost', () => {
    const w = bodies(), a = make(w.scene), b = make(w.scene);
    a.showPoses(w.source); b.showPoses(w.source);
    expect(a.root.visible).toBe(false); expect(a.state).toBe('hidden'); expect(b.root.visible).toBe(true);
    const robotGhost = new RVRobotGhost(w.scene);
    expect(robotGhost).toBeInstanceOf(RVPoseGhost);
    ghosts.push(robotGhost);
    // A robot ghost that becomes visible hides the pose ghost (same arbitration).
    (robotGhost as unknown as { present(state: string): void }).present('reachable');
    expect(b.root.visible).toBe(false);
  });

  it('dispose releases clones and materials, never the shared geometry', () => {
    const w = bodies(), ghost = make(w.scene);
    ghost.showPoses(w.source);
    const material = meshesOf(ghost.root)[0].material as MeshBasicMaterial;
    const materialDispose = vi.spyOn(material, 'dispose'), geometryDispose = vi.spyOn(w.plate.geometry, 'dispose');
    ghost.dispose();
    expect(ghost.disposed).toBe(true); expect(ghost.root.parent).toBeNull(); expect(ghost.root.children).toHaveLength(0);
    expect(materialDispose).toHaveBeenCalledTimes(1); expect(geometryDispose).not.toHaveBeenCalled();
    expect(ghost.showPoses(w.source)).toBe(false);
  });
});
