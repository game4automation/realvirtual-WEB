// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 D22 — clearing a model takes its root out of the scene wherever it hangs. Normally the root is a
 * child of the scene (`scene.remove` as before); inside an AR session the scene content sits in the placement
 * group, where `scene.remove` is a no-op and a disposed root would stay in the graph.
 */

import { describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import { ModelLoadController } from '../src/core/viewer/rv-viewer-model-load';

function controller(scene: Scene) {
  const c = Object.create(ModelLoadController.prototype) as { v: { scene: Scene }; detachFromScene(root: Object3D): void };
  c.v = { scene };
  return c;
}

describe('detachFromScene', () => {
  it('uses scene.remove for a direct child, exactly as before', () => {
    const scene = new Scene(), root = new Group(); scene.add(root);
    const remove = vi.spyOn(scene, 'remove');
    controller(scene).detachFromScene(root);
    expect(remove).toHaveBeenCalledWith(root);
    expect(root.parent).toBeNull();
  });

  it('removes a root that the AR placement group holds', () => {
    const scene = new Scene(), content = new Group(), root = new Group();
    content.add(root); scene.add(content);
    controller(scene).detachFromScene(root);
    expect(root.parent).toBeNull();
    expect(content.children).toEqual([]);
    expect(scene.children).toEqual([content]);
  });

  it('accepts a root that has no parent', () => {
    const scene = new Scene(), root = new Group();
    expect(() => controller(scene).detachFromScene(root)).not.toThrow();
  });
});
