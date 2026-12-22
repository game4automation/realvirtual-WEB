// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * sink-dissolve-render.test.ts — browser still of Sink.Dissolve (plan-2491): a real
 * WebGL frame in the middle of the fade shows fewer part pixels than the intact MU,
 * and the node is gone after the fade.
 */
import { describe, it, expect } from 'vitest';
import { BoxGeometry, Color, Mesh, MeshBasicMaterial, Object3D, OrthographicCamera, Scene, Vector3, WebGLRenderer } from 'three';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVSink } from '../src/core/engine/rv-sink';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { AABB } from '../src/core/engine/rv-aabb';

const DT = 1 / 60;

function litPixels(r: WebGLRenderer, scene: Scene, cam: OrthographicCamera): number {
  r.render(scene, cam);
  const gl = r.getContext();
  const w = r.domElement.width, h = r.domElement.height;
  const px = new Uint8Array(w * h * 4);
  gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
  let n = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i] > 200 && px[i + 1] < 80) n++; // red part on black
  return n;
}

describe('Sink.Dissolve render', () => {
  it('a frame mid-fade shows less of the part than the intact MU; the node is gone after the fade', async () => {
    const renderer = new WebGLRenderer({ preserveDrawingBuffer: true });
    renderer.setSize(64, 64);
    renderer.setClearColor(new Color(0x000000), 1);
    const scene = new Scene();
    const tm = new RVTransportManager();
    tm.scene = scene;
    const sinkNode = new Object3D();
    scene.add(sinkNode);
    const sink = new RVSink(sinkNode, AABB.fromHalfSize(sinkNode, new Vector3(0.5, 0.5, 0.5)));
    sink.Dissolve = true;
    sink.DestroyFadeTime = 1;
    sink.init({ transportManager: tm, signalStore: null, reapply: undefined } as never);
    await tm.ensureRetirer();
    const n = new Object3D();
    n.add(new Mesh(new BoxGeometry(0.4, 0.4, 0.4), new MeshBasicMaterial({ color: 0xff0000 })));
    scene.add(n);
    n.updateMatrixWorld(true);
    const mu = new RVMovingUnit(n, 'src', new Vector3(0.2, 0.2, 0.2));
    mu.updateAABB();
    const cam = new OrthographicCamera(-0.5, 0.5, 0.5, -0.5, 0.1, 10);
    cam.position.set(0, 0, 3);
    cam.lookAt(0, 0, 0);
    const before = litPixels(renderer, scene, cam);
    expect(before).toBeGreaterThan(500);
    tm.mus.push(mu);
    tm.update(DT);
    for (let i = 0; i < 28; i++) tm.update(DT); // ~0.5 s of 1 s
    expect(tm.retiringCount).toBe(1);
    const mid = litPixels(renderer, scene, cam);
    expect(mid).toBeLessThan(before * 0.9);
    for (let i = 0; i < 40; i++) tm.update(DT);
    expect(n.parent).toBeNull();
    expect(litPixels(renderer, scene, cam)).toBe(0);
    renderer.dispose();
  });
});
