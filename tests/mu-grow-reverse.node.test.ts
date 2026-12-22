/**
 * Spawn grow-out effect on a belt that runs against the direction guessed at spawn.
 *
 * Customer report 2026-12-10: a Source spawns onto a STOPPED belt, getDischargeDirection
 * takes sign(speed) || 1 (forward), the clip plane is fixed at the forward leading edge.
 * When the belt then runs BACKWARD the MU moves away from the plane and stayed clipped
 * for good (ghost). The grow must end once the MU moves against the axis past its spawn
 * spot; forward travel keeps the existing emerge-then-finish behaviour.
 */
import { describe, it, expect } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Vector3 } from 'three';
import { createMUGrow } from '../src/core/engine/rv-mu-dissolve';

function spawn(): { node: Group; mesh: Mesh; original: MeshStandardMaterial } {
  const node = new Group();
  const original = new MeshStandardMaterial();
  const mesh = new Mesh(new BoxGeometry(0.4, 0.2, 0.3), original);
  node.add(mesh);
  node.updateMatrixWorld(true);
  return { node, mesh, original };
}

// MU 0.4 m long along +X, node origin in its centre: leading edge +0.2, trailing edge -0.2.
const axis = new Vector3(1, 0, 0);
const plane = new Vector3(0.2, 0, 0);
const trailingRel = -0.2;

describe('MU spawn grow on a reversing belt', () => {
  it('stopped at spawn, then backward: the grow finishes and the MU gets its own material back', () => {
    const { node, mesh, original } = spawn();
    const grow = createMUGrow(node, axis, plane, trailingRel);
    expect(mesh.material).not.toBe(original); // clipped clone installed

    expect(grow.update(new Vector3(0, 0, 0)).finished).toBe(false); // belt stopped
    const back = grow.update(new Vector3(-0.05, 0, 0));             // belt runs backward
    expect(back.finished).toBe(true);
    grow.dispose();
    expect(mesh.material).toBe(original); // opaque, no clip left
  });

  it('forward travel is unchanged: clipped while emerging, finished once the trailing edge clears the plane', () => {
    const { node, mesh, original } = spawn();
    const grow = createMUGrow(node, axis, plane, trailingRel);
    expect(grow.update(new Vector3(0, 0, 0)).finished).toBe(false);
    expect(grow.update(new Vector3(0.2, 0, 0)).finished).toBe(false);
    expect(grow.update(new Vector3(0.42, 0, 0)).finished).toBe(false); // inside the glow band
    expect(grow.update(new Vector3(0.44, 0, 0)).finished).toBe(true);
    grow.dispose();
    expect(mesh.material).toBe(original);
  });

  it('a belt that stays stopped keeps the MU clipped (no early finish)', () => {
    const { node } = spawn();
    const grow = createMUGrow(node, axis, plane, trailingRel);
    for (let i = 0; i < 5; i++) expect(grow.update(new Vector3(0, 0, 0)).finished).toBe(false);
    expect(grow.update(new Vector3(-0.0005, 0, 0)).finished).toBe(false); // sub-millimetre jitter
    grow.dispose();
  });
});
