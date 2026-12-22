// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * screenshot-crop-baked-node.test.ts — `web_screenshot {path}` crops to a node whose geometry
 * was merged into an ancestor's chunk.
 *
 * Found in an AI-driven modelling session (2026-11-20): `web_screenshot {path:"Hochregal/Warehouse"}`
 * on a parametric family node answered "has no renderable bounds". After the bake such a node
 * has no mesh below it — its triangles are segments of a chunk that hangs elsewhere — so the
 * crop takes the same fallback `computeSubtreeAABB` takes (plan-756 F6): the segment boxes of
 * the node's subtree, through the installed chunk bounds source.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Box3, BoxGeometry, Mesh, Object3D, PerspectiveCamera, Scene, Vector3 } from 'three';
import { captureFrameCanvas } from '../src/plugins/mcp-bridge/rv-frame-capture';
import { setChunkBoundsSource } from '../src/core/engine/rv-traverse-utils';
import type { RVViewer } from '../src/core/rv-viewer';

const BW = 800, BH = 600;

function rig() {
  const scene = new Scene();
  const camera = new PerspectiveCamera(50, BW / BH, 0.1, 100);
  camera.position.set(0, 0, 10);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  const family = new Object3D();      // survives the bake, owns no mesh
  family.name = 'Warehouse';
  const marker = new Object3D();      // nothing below it, nothing in a chunk
  marker.name = 'Marker';
  const part = new Mesh(new BoxGeometry(1, 1, 1));
  part.name = 'Part';
  scene.add(family, marker, part);
  scene.updateMatrixWorld(true);
  const nodes: Record<string, Object3D> = { 'Hochregal/Warehouse': family, 'Hochregal/Marker': marker, 'Hochregal/Part': part };
  const canvas = document.createElement('canvas');
  canvas.width = BW; canvas.height = BH;
  const viewer = {
    renderer: { domElement: canvas }, scene, camera,
    renderFrameForCapture: () => {},
    registry: { getNode: (p: string) => nodes[p] ?? null },
  } as unknown as RVViewer;
  return { viewer, family };
}

afterEach(() => setChunkBoundsSource(null));

describe('web_screenshot crop to a node of a baked model', () => {
  it('crops to the chunk segments of a node that owns no mesh', () => {
    const { viewer, family } = rig();
    // The node's geometry: a 1 m box right of the centre, as the bake registry would answer.
    const segments = new Box3(new Vector3(1, -0.5, -0.5), new Vector3(2, 0.5, 0.5));
    setChunkBoundsSource({
      chunkBoundsOf: (node, target) => { if (node !== family) return false; target.union(segments); return true; },
    });
    const shot = captureFrameCanvas(viewer, { path: 'Hochregal/Warehouse' });
    expect(shot).not.toHaveProperty('error');
    const { crop } = shot as { crop: { left: number; top: number; width: number; height: number } };
    // A real crop: right half of the frame, smaller than the frame.
    expect(crop.left).toBeGreaterThan(BW / 2);
    expect(crop.width).toBeGreaterThan(10);
    expect(crop.width).toBeLessThan(BW / 2);
    expect(crop.height).toBeLessThan(BH);
  });

  it('a mesh node crops as before, without asking the chunk source', () => {
    const { viewer } = rig();
    let asked = 0;
    setChunkBoundsSource({ chunkBoundsOf: () => { asked++; return false; } });
    const shot = captureFrameCanvas(viewer, { path: 'Hochregal/Part' });
    expect(shot).not.toHaveProperty('error');
    expect(asked).toBe(0);
  });

  it('a node with neither meshes nor segments still refuses', () => {
    const { viewer } = rig();
    setChunkBoundsSource({ chunkBoundsOf: () => false });
    expect(captureFrameCanvas(viewer, { path: 'Hochregal/Marker' }))
      .toEqual({ error: 'Node "Hochregal/Marker" has no renderable bounds' });
    setChunkBoundsSource(null);
    expect(captureFrameCanvas(viewer, { path: 'Hochregal/Marker' })).toHaveProperty('error');
  });
});
