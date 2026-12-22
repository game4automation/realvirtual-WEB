// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, type WebGLRenderer } from 'three';
import { RVViewer } from '../src/core/rv-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { createTestViewer } from './helpers/create-test-viewer';

describe('viewer dispose and remount (plan-2286)', () => {
  // Native WebGPU uses device destruction, not WebGL isContextLost().
  it.each(['webgl', 'webgpu-gl'] as const)('%s remount loads on a fresh context without a lost-context overlay', async (kind) => {
    const geometry = new BoxGeometry(1, 1, 1);
    const material = new MeshStandardMaterial();
    const root = new Group();
    root.name = 'Remount';
    root.add(new Mesh(geometry, material));
    const data = await objectToGlb(root);
    geometry.dispose();
    material.dispose();

    const handle = await createTestViewer(kind, { desRunner: false });
    let disposed = false;
    let remounted: RVViewer | undefined;
    // The headless harness has no app shell; bind its host error UI to the same event as main.ts.
    const contextLost = vi.fn(() => {
      const overlay = document.createElement('div');
      overlay.setAttribute('role', 'alert');
      overlay.textContent = 'The 3D graphics context was lost';
      handle.container.appendChild(overlay);
    });
    try {
      await handle.viewer.loadModel('remount.glb', { data: data.slice(0) });
      const renderer = handle.viewer.renderer as unknown as WebGLRenderer;
      const oldContext = renderer.getContext();
      const lost = new Promise<void>((resolve) => {
        renderer.domElement.addEventListener('webglcontextlost', () => resolve(), { once: true });
      });
      handle.viewer.on('renderer-context-lost', contextLost);
      // Assert production teardown before the helper's safety net can release the context.
      handle.viewer.dispose();
      disposed = true;
      expect(renderer.getContext().isContextLost()).toBe(true);
      handle.container.replaceChildren();

      remounted = await RVViewer.create(handle.container, { renderer: kind, ground: false, autoResize: false });
      remounted.on('renderer-context-lost', contextLost);
      await remounted.loadModel('remount.glb', { data: data.slice(0) });
      await remounted.whenSceneReady();
      await lost; // Context-loss events are asynchronous; include the old canvas event in the check.
      const context = (remounted.renderer as unknown as WebGLRenderer).getContext();
      expect(remounted.currentModelRoot).toBeTruthy();
      expect(context).not.toBe(oldContext);
      expect(context.isContextLost()).toBe(false);
      expect(oldContext.isContextLost()).toBe(true);
      expect(contextLost).not.toHaveBeenCalled();
      expect(handle.container.querySelector('[role="alert"]')).toBeNull();
    } finally {
      remounted?.dispose();
      if (!disposed) handle.dispose();
      handle.container.remove();
    }
  }, 60_000);
});
