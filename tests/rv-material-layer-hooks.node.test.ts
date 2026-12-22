// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial } from 'three';

it('beforeOwner is a no-op before the lazy material layer installs its hook', async () => {
  vi.resetModules();
  const { materialLayers } = await import('../src/core/engine/rv-material-layer-hooks');
  const material = new MeshStandardMaterial();
  const mesh = new Mesh(new BoxGeometry(), material);
  const clone = vi.spyOn(material, 'clone');
  const dispose = vi.spyOn(material, 'dispose');
  expect(() => materialLayers.beforeOwner(mesh)).not.toThrow();
  expect(mesh.material).toBe(material);
  expect(clone).not.toHaveBeenCalled(); expect(dispose).not.toHaveBeenCalled();
  clone.mockRestore(); dispose.mockRestore(); mesh.geometry.dispose(); material.dispose();
});
