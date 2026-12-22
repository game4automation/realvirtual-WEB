// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Max Quality floor reflection: the mirror is rendered ONCE per frame.
 *
 * three fires `Mesh.onBeforeRender` in every `renderer.render` whose render
 * list holds the mirror — the RenderPass, the GTAO normal pass and the
 * OutlinePass depth pass. The two latter render with `scene.overrideMaterial`
 * set, so they never sample the mirror texture; re-rendering the mirrored
 * scene there doubled the reflection cost (customer frame: 20 M mirror
 * triangles against 10.3 M visible). The pipeline here is the production one
 * (rv-post-processing.ts: RenderPass → GTAO → Bloom → Output, plus the
 * selection OutlinePass).
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  BoxGeometry, Mesh, MeshStandardMaterial, PerspectiveCamera, Scene, Vector2, WebGLRenderer, AmbientLight,
} from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { OutlinePass } from 'three/addons/postprocessing/OutlinePass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import {
  createFrameStats, resetFrameStats, finalizeFrameStats, instrumentComposerPasses, setActiveFrameStats,
  type RenderInfoLike,
} from '../src/core/engine/rv-frame-stats';
import { createGroundReflector } from '../src/core/engine/rv-ground-reflector';

const BOXES = 3;

function makeRenderer(): WebGLRenderer | null {
  try {
    const r = new WebGLRenderer();
    r.setSize(64, 64);
    (r.info as unknown as { autoReset: boolean }).autoReset = false;
    return r;
  } catch {
    return null;
  }
}

function world() {
  const scene = new Scene();
  scene.add(new AmbientLight(0xffffff, 1));
  const meshes: Mesh[] = [];
  for (let i = 0; i < BOXES; i++) {
    const m = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0xff0000 }));
    m.position.set(i * 2 - 2, 0.5, 0);
    scene.add(m);
    meshes.push(m);
  }
  const camera = new PerspectiveCamera(50, 1, 0.1, 100);
  camera.position.set(0, 5, 10);
  camera.lookAt(0, 0, 0);
  const checker = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
  const reflector = createGroundReflector(false, checker)!;
  reflector.visible = true;
  scene.add(reflector);
  return { scene, camera, meshes, reflector };
}

describe('ground reflector — one mirror render per frame (Max Quality)', () => {
  afterEach(() => setActiveFrameStats(null));

  it('RenderPass + GTAO + Bloom + Output + OutlinePass: the mirrored scene is rendered exactly once', () => {
    const renderer = makeRenderer();
    if (!renderer) return;
    try {
      const { scene, camera, meshes, reflector } = world();
      const composer = new EffectComposer(renderer);
      composer.addPass(new RenderPass(scene, camera));
      const gtao = new GTAOPass(scene, camera, 32, 32);
      gtao.output = GTAOPass.OUTPUT.Default;
      composer.addPass(gtao);
      const outline = new OutlinePass(new Vector2(64, 64), scene, camera);
      outline.selectedObjects = [meshes[1]];
      composer.addPass(outline);
      composer.addPass(new UnrealBloomPass(new Vector2(32, 32), 0.25, 0.4, 0.8));
      composer.addPass(new OutputPass());

      const info = renderer.info as unknown as RenderInfoLike;
      const frame = createFrameStats();
      setActiveFrameStats(frame);
      const renderFrame = () => {
        renderer.info.reset();
        resetFrameStats(frame);
        instrumentComposerPasses(composer.passes, info, frame, [null]);
        composer.render();
        finalizeFrameStats(frame, info);
      };

      for (let i = 0; i < 3; i++) {
        renderFrame();
        // Blur off (default): one mirror render draws the boxes once.
        expect(frame.reflection.calls).toBe(BOXES);
        expect(frame.reflection.triangles).toBe(BOXES * 12);
      }
      reflector.dispose();
    } finally {
      renderer.dispose();
    }
  });
});
