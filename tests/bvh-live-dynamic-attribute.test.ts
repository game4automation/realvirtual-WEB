// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import {
  BufferAttribute, BufferGeometry, DynamicDrawUsage, Group, Mesh, MeshBasicMaterial,
  PerspectiveCamera, Scene, WebGLRenderer,
} from 'three';
import { createBVHPort } from '../src/core/engine/rv-bvh-build-port';
import { computeBVHAsync } from '../src/core/engine/rv-scene-loader';

function triangle(): BufferGeometry {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array([
    0, 0, 0, 1, 0, 0, 0, 1, 0,
  ]), 3));
  geometry.setIndex([0, 1, 2]);
  return geometry;
}

describe('runtime BVH builds while dynamic attributes render', () => {
  it('keeps live arrays attached while a real BVH worker builds and static meshes still transfer', async () => {
    const renderer = new WebGLRenderer({ canvas: document.createElement('canvas') });
    renderer.setSize(64, 64);
    const scene = new Scene();
    const root = new Group();
    scene.add(root);
    const material = new MeshBasicMaterial();
    const dynamic = new Mesh(triangle(), material);
    const stationary = new Mesh(triangle(), material);
    stationary.position.x = -1;
    // Keep both draws active even during the detached-buffer negative case.
    dynamic.frustumCulled = stationary.frustumCulled = false;
    root.add(dynamic, stationary);
    const position = dynamic.geometry.getAttribute('position') as BufferAttribute;
    position.setUsage(DynamicDrawUsage);
    const array = position.array;
    const length = array.length;
    const camera = new PerspectiveCamera(60, 1, 0.1, 10);
    camera.position.z = 3;
    const port = createBVHPort();
    const errors = vi.spyOn(console, 'error');
    const renderErrors: unknown[] = [];
    const liveLengths: number[] = [];
    const transferredStaticLengths: number[] = [];
    let frames = 0;
    let workerPosts = 0;
    let build: Promise<boolean> | undefined;

    const renderFrame = () => {
      position.setX(0, ++frames * 0.001);
      position.needsUpdate = true;
      liveLengths.push(position.array.length);
      try { renderer.render(scene, camera); }
      catch (error) { renderErrors.push(error); }
    };

    // Observe the REAL native transport; no fake Worker or simulated transfer.
    // Probe immediately after postMessage, before a worker reply can restore
    // arrays. This makes the failure window deterministic even for one triangle.
    const nativePost = Worker.prototype.postMessage;
    const post = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: Worker, message: unknown, options?: StructuredSerializeOptions,
    ) {
      nativePost.call(this, message, options);
      if (!message || typeof message !== 'object' || !('position' in message) || !('options' in message)) return;
      workerPosts++;
      transferredStaticLengths.push(stationary.geometry.getAttribute('position').array.length);
      for (let i = 0; i < 3; i++) renderFrame();
    });

    try {
      // The runtime load gate renders once before computeBVHAsync, so WebGL
      // already knows the original attribute buffer sizes.
      renderFrame();
      expect(renderer.info.render.calls).toBe(2);
      let finished = false;
      build = computeBVHAsync(root, port, {
        shouldAbort: () => false,
        transferable: undefined,
      }).finally(() => { finished = true; });
      while (!finished) {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        renderFrame();
      }
      expect(await build).toBe(true);
      expect(renderErrors).toEqual([]);
      expect(errors.mock.calls.some(args => args.some(arg => String(arg).includes('Resizing buffer attributes')))).toBe(false);
      // Fail visibly if the browser cannot start the real worker; an inline
      // fallback must not make this reproduction appear to pass.
      expect(workerPosts).toBe(2);
      expect(dynamic.geometry.boundsTree?.indirect).toBe(true);
      expect(stationary.geometry.boundsTree?.indirect).toBe(false);
      expect(transferredStaticLengths).toContain(0);
      expect(frames).toBeGreaterThanOrEqual(7);
      expect(liveLengths.every(value => value === length)).toBe(true);
      expect(position.array).toBe(array);
    } finally {
      port.dispose();
      await build?.catch(() => undefined);
      post.mockRestore();
      errors.mockRestore();
      dynamic.geometry.dispose();
      stationary.geometry.dispose();
      material.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    }
  });
});
