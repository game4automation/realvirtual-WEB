// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import {
  BasicDepthPacking, Box3, Color, DoubleSide, Mesh, MeshBasicMaterial, MeshDepthMaterial,
  NoBlending, OrthographicCamera, PlaneGeometry, Scene, ShaderMaterial, Vector2, Vector3,
  Vector4, WebGLRenderTarget, type Object3D, type WebGLRenderer,
} from 'three';
import type { RVEmbedLookResource } from './rv-embed-look-jobs';

export interface RVEmbedContactShadow extends RVEmbedLookResource {
  /** Detached until its generation is adopted by the viewer. */
  readonly plane: Mesh<PlaneGeometry, MeshBasicMaterial>;
}

const RESOLUTION = 256;
const vertexShader = `
  varying vec2 vUv;
  void main() {
    vUv = uv;
    gl_Position = vec4(position.xy, 0.0, 1.0);
  }
`;
const fragmentShader = `
  uniform sampler2D source;
  uniform vec2 direction;
  varying vec2 vUv;
  void main() {
    vec4 sum = texture2D(source, vUv) * 0.2270270270;
    sum += (texture2D(source, vUv + direction) + texture2D(source, vUv - direction)) * 0.1945945946;
    sum += (texture2D(source, vUv + direction * 2.0) + texture2D(source, vUv - direction * 2.0)) * 0.1216216216;
    sum += (texture2D(source, vUv + direction * 3.0) + texture2D(source, vUv - direction * 3.0)) * 0.0540540541;
    sum += (texture2D(source, vUv + direction * 4.0) + texture2D(source, vUv - direction * 4.0)) * 0.0162162162;
    gl_FragColor = sum;
  }
`;

/**
 * Static ContactShadows principle: underside depth/occlusion, then an X/Z blur.
 * No model visibility, layer, index or draw-range writes. Only this embed's own
 * helpers may be hidden during capture. The embed never saves a document (R13).
 * This module is deliberately reachable only through the studio's lazy import.
 */
export function bakeEmbedContactShadow(
  renderer: WebGLRenderer, scene: Scene, box: Box3, helpers: readonly Object3D[],
  opacity: number, layers: number, signal: AbortSignal,
): RVEmbedContactShadow {
  signal.throwIfAborted();
  const size = box.getSize(new Vector3());
  const center = box.getCenter(new Vector3());
  const scale = Math.max(size.x, size.y, size.z, 0.001);
  // Four blur texels per direction fit comfortably inside this empty border.
  const margin = Math.max(size.x, size.z, 0.001) * 0.06;
  const width = Math.max(size.x, 0.001) + margin * 2;
  const depth = Math.max(size.z, 0.001) + margin * 2;
  const gap = scale * 0.0001;
  const camera = new OrthographicCamera(-width / 2, width / 2, depth / 2, -depth / 2, 0, size.y + gap * 2);
  camera.position.set(center.x, box.min.y - gap, center.z);
  camera.up.set(0, 0, 1);
  camera.lookAt(center.x, box.max.y, center.z);
  camera.layers.mask = layers; // A new capture camera, never a model layer change.
  camera.updateMatrixWorld(true);

  const mask = new WebGLRenderTarget(RESOLUTION, RESOLUTION);
  const scratch = new WebGLRenderTarget(RESOLUTION, RESOLUTION, { depthBuffer: false });
  const depthMaterial = new MeshDepthMaterial({ depthPacking: BasicDepthPacking, side: DoubleSide, blending: NoBlending });
  const blur = (source: WebGLRenderTarget, x: number, y: number) => new ShaderMaterial({
    uniforms: { source: { value: source.texture }, direction: { value: new Vector2(x / RESOLUTION, y / RESOLUTION) } },
    vertexShader, fragmentShader, depthTest: false, depthWrite: false, blending: NoBlending,
  });
  const horizontal = blur(mask, 1, 0);
  const vertical = blur(scratch, 0, 1);
  const quad = new Mesh(new PlaneGeometry(2, 2), horizontal);
  quad.frustumCulled = false;
  const blurScene = new Scene();
  blurScene.add(quad);
  const plane = new Mesh(new PlaneGeometry(width, depth), new MeshBasicMaterial({
    color: 0x000000, alphaMap: mask.texture, transparent: true, depthWrite: false,
    opacity, toneMapped: false,
  }));
  plane.name = '__rv_embed_contact_shadow';
  plane.userData._rvGroundPlane = true; // Shared content-bounds exclusion.
  plane.raycast = () => {}; // Also safe for direct THREE.Raycaster consumers.
  plane.rotation.x = -Math.PI / 2;
  plane.position.set(center.x, box.min.y - gap, center.z);
  // The underside camera's +Z image-up is the opposite of the ground's UV-up.
  const uv = plane.geometry.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
  uv.needsUpdate = true;

  let disposed = false;
  const handle: RVEmbedContactShadow = {
    plane,
    dispose() {
      if (disposed) return;
      disposed = true;
      plane.removeFromParent();
      plane.geometry.dispose();
      plane.material.dispose();
      mask.dispose();
      scratch.dispose();
      horizontal.dispose();
      vertical.dispose();
    },
  };
  const target = renderer.getRenderTarget();
  const face = renderer.getActiveCubeFace();
  const mip = renderer.getActiveMipmapLevel();
  const clearColor = renderer.getClearColor(new Color());
  const clearAlpha = renderer.getClearAlpha();
  const viewport = renderer.getViewport(new Vector4());
  const scissor = renderer.getScissor(new Vector4());
  const scissorTest = renderer.getScissorTest();
  // Renderer getters describe the default framebuffer in logical pixels; each
  // render target stores its own viewport/scissor in physical pixels instead.
  const targetState = target ? {
    viewport: target.viewport.clone(), scissor: target.scissor.clone(), scissorTest: target.scissorTest,
  } : null;
  const autoClear = renderer.autoClear;
  const background = scene.background;
  const override = scene.overrideMaterial;
  const xr = renderer.xr.enabled;
  const shadowEnabled = renderer.shadowMap.enabled;
  const shadowAutoUpdate = renderer.shadowMap.autoUpdate;
  const shadowNeedsUpdate = renderer.shadowMap.needsUpdate;
  const visibility = helpers.map(helper => helper.visible);
  try {
    renderer.xr.enabled = false;
    renderer.shadowMap.enabled = false;
    renderer.shadowMap.autoUpdate = false;
    renderer.shadowMap.needsUpdate = false;
    // Explicit clears also work when a host has disabled autoClearColor/Depth.
    renderer.autoClear = false;
    renderer.setScissorTest(false);
    renderer.setClearColor(0x000000, 0);
    scene.background = null;
    scene.overrideMaterial = depthMaterial;
    for (const helper of helpers) helper.visible = false;
    renderer.setRenderTarget(mask);
    renderer.clear(true, true, true);
    renderer.render(scene, camera);
    signal.throwIfAborted();
    renderer.setRenderTarget(scratch);
    renderer.clear(true, true, true);
    renderer.render(blurScene, camera);
    quad.material = vertical;
    renderer.setRenderTarget(mask);
    renderer.clear(true, true, true);
    renderer.render(blurScene, camera);
    signal.throwIfAborted();
    return handle;
  } catch (error) {
    handle.dispose();
    throw error;
  } finally {
    helpers.forEach((helper, index) => { helper.visible = visibility[index]; });
    scene.overrideMaterial = override;
    scene.background = background;
    renderer.autoClear = autoClear;
    renderer.xr.enabled = xr;
    renderer.shadowMap.enabled = shadowEnabled;
    renderer.shadowMap.autoUpdate = shadowAutoUpdate;
    renderer.shadowMap.needsUpdate = shadowNeedsUpdate;
    renderer.setRenderTarget(null);
    renderer.setViewport(viewport);
    renderer.setScissor(scissor);
    renderer.setScissorTest(scissorTest);
    if (target && targetState) {
      target.viewport.copy(targetState.viewport);
      target.scissor.copy(targetState.scissor);
      target.scissorTest = targetState.scissorTest;
      // Rebinding applies target pixels directly, without the canvas pixel ratio.
      renderer.setRenderTarget(target, face, mip);
    }
    renderer.setClearColor(clearColor, clearAlpha);
    depthMaterial.dispose();
    quad.geometry.dispose();
  }
}
