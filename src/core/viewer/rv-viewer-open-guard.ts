// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { WebGLRenderer, Object3D, Camera, Scene, Material } from 'three';
import { assertOwns, owns, currentOpenIntent, type DocumentOpenContext } from '../engine/rv-document-open';

export function ownsViewerOpen(context: DocumentOpenContext): boolean { return !currentOpenIntent() || owns(context); }

/** A click supersedes a continuation before the next viewer load changes generation. */
export function assertViewerOpen(context?: DocumentOpenContext): void {
  if (context && currentOpenIntent()) assertOwns(context);
}

export function compileAsyncTolerant(
  gl: WebGLRenderer,
  scene: Object3D,
  camera: Camera,
  cancelled: () => boolean,
): Promise<void> {
  const materials = gl.compile(scene, camera, scene as Scene) as Set<Material>;
  const props = (gl as unknown as { properties: { get(m: Material): { currentProgram?: { isReady(): boolean } } } }).properties;
  const ext = (gl as unknown as { extensions: { get(name: string): unknown } }).extensions;
  return new Promise<void>((resolve) => {
    const check = (): void => {
      if (cancelled()) { resolve(); return; }
      for (const material of [...materials]) {
        const program = props.get(material).currentProgram;
        // No program any more = the material was disposed: nothing to wait for.
        if (!program || program.isReady()) materials.delete(material);
      }
      if (materials.size === 0) { resolve(); return; }
      setTimeout(check, 10);
    };
    if (ext.get('KHR_parallel_shader_compile') !== null) check();
    else setTimeout(check, 10);
  });
}
