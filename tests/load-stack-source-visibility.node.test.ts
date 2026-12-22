// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial } from 'three';
import { RVLoadStack } from '../src/core/engine/rv-load-stack';
import { RV_INACTIVE_KEY } from '../src/core/engine/rv-authored-inactive';

describe('LoadStack carton source visibility ownership', () => {
  it('drops a live clone binding without restoring the source and can bind it again', () => {
    const root = new Group(), geometry = new BoxGeometry(), material = new MeshBasicMaterial();
    const source = new Mesh(geometry, material); root.add(source);
    const config = new RVLoadStack(root);
    try {
      config.CartonMesh = source; config.reapplyConfig('CartonMesh');
      const clone = root.clone(true), counterpart = clone.children[0];
      const off = config.bindCloneSource(clone, root); off(); off();
      expect(source.visible).toBe(false); expect(counterpart.visible).toBe(false);
      config.bindCloneSource(clone, root);
      config.CartonMesh = null; config.reapplyConfig('CartonMesh');
      expect(source.visible).toBe(true); expect(counterpart.visible).toBe(true);
    } finally { config.dispose(); geometry.dispose(); material.dispose(); }
  });
  it.each([false, true])('restores the prior source on re-point, clear and dispose (initially hidden: %s)', hidden => {
    const root = new Group();
    const geometry = new BoxGeometry(), material = new MeshBasicMaterial();
    const a = new Mesh(geometry, material), b = new Mesh(geometry, material);
    root.add(a, b); a.visible = !hidden;
    if (hidden) a.userData[RV_INACTIVE_KEY] = true;
    const config = new RVLoadStack(root);
    try {
      config.CartonMesh = a; config.reapplyConfig('CartonMesh');
      expect(a.visible).toBe(false);
      config.CartonMesh = b; config.reapplyConfig('CartonMesh');
      expect(a.visible).toBe(!hidden); expect(a.userData[RV_INACTIVE_KEY]).toBe(hidden ? true : undefined);
      expect(a.userData._rvLoadStack).toBeUndefined(); expect(b.visible).toBe(false);
      config.CartonMesh = null; config.reapplyConfig('CartonMesh');
      expect(b.visible).toBe(true); expect(b.userData[RV_INACTIVE_KEY]).toBeUndefined();
      config.CartonMesh = a; config.reapplyConfig('CartonMesh'); config.dispose();
      expect(a.visible).toBe(!hidden); expect(a.userData._rvLoadStack).toBeUndefined();
    } finally { config.dispose(); geometry.dispose(); material.dispose(); }
  });
});
