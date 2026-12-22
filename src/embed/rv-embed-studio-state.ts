// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { AmbientLight, DirectionalLight, Scene, WebGLRenderer } from 'three';

export function normalizeEmbedExposure(value: number | undefined): number {
  if (value === undefined) return 1;
  if (Number.isFinite(value) && value >= 0.1 && value <= 4) return value;
  console.warn('[rv-embed] exposure must be finite and within 0.1..4; using 1.0');
  return 1;
}

/** Preserve host settings as well as defaults; the look owns its shadow maps. */
export function captureEmbedStudioState(
  scene: Scene, renderer: WebGLRenderer, ambient: AmbientLight, sun: DirectionalLight,
): () => void {
  const environment = scene.environment;
  const intensity = scene.environmentIntensity;
  const toneMapping = renderer.toneMapping;
  const exposure = renderer.toneMappingExposure;
  const shadowEnabled = renderer.shadowMap.enabled;
  const shadowType = renderer.shadowMap.type;
  const shadowAutoUpdate = renderer.shadowMap.autoUpdate;
  const shadowNeedsUpdate = renderer.shadowMap.needsUpdate;
  const ambientIntensity = ambient.intensity;
  const sunIntensity = sun.intensity;
  const position = sun.position.clone();
  const target = sun.target.position.clone();
  const castShadow = sun.castShadow;
  const shadow = sun.shadow;
  sun.shadow = shadow.clone();
  return () => {
    scene.environment = environment;
    scene.environmentIntensity = intensity;
    renderer.toneMapping = toneMapping;
    renderer.toneMappingExposure = exposure;
    renderer.shadowMap.enabled = shadowEnabled;
    renderer.shadowMap.type = shadowType;
    renderer.shadowMap.autoUpdate = shadowAutoUpdate;
    renderer.shadowMap.needsUpdate = shadowNeedsUpdate;
    ambient.intensity = ambientIntensity;
    sun.intensity = sunIntensity;
    sun.position.copy(position);
    sun.target.position.copy(target);
    sun.castShadow = castShadow;
    sun.shadow.dispose();
    sun.shadow = shadow;
  };
}
