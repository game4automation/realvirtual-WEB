// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { pairCloneWithTemplate, stripRuntimeCloneExtras } from '../src/core/engine/rv-runtime-clone';
import { categoryOf } from '../src/core/engine/rv-component-category';
import { registerPrimitiveComponent } from '../src/core/engine/rv-primitive';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { collectTypeCounts, collectTypeRows, filterCount, sceneRow, type SceneRowContext } from '../src/core/hmi/hierarchy-rows';
import type { HierarchyFilterId } from '../src/core/hmi/hierarchy-utils';

registerPrimitiveComponent();

function fixture() {
  const scene = new Scene();
  const template = new Object3D(); template.name = 'Pallet';
  template.userData.realvirtual = { Primitive: { Shape: 'Box' }, MU: {}, BoxCollider: {} };
  const child = new Object3D(); child.name = 'Carton';
  child.userData.realvirtual = { MU: {}, BoxCollider: {} };
  template.add(child);
  const clone = template.clone();
  pairCloneWithTemplate(clone, template);
  stripRuntimeCloneExtras(clone);
  const unpaired = template.clone(); stripRuntimeCloneExtras(unpaired);
  scene.add(template, clone, unpaired);
  const paths = new Map<Object3D, string>([[template, 'Pallet'], [child, 'Pallet/Carton']]);
  const ctx: SceneRowContext = {
    getPathForNode: node => paths.get(node) ?? null,
    modelRoot: null, overlay: null, hideRuntime: false,
  };
  return { scene, template, clone, unpaired, ctx };
}

describe('runtime clone hierarchy badges and type filters (plan-2714 P2)', () => {
  it('shows template types on each paired node without adding extras or document identity', () => {
    const f = fixture();
    for (const [template, clone] of [[f.template, f.clone], [f.template.children[0], f.clone.children[0]]]) {
      expect(sceneRow(clone, f.ctx).types).toEqual(sceneRow(template, f.ctx).types);
      expect(sceneRow(clone, f.ctx).types).toContain('MU');
      expect(sceneRow(clone, f.ctx)).toMatchObject({ runtime: true, path: null, hasOverrides: false });
      expect(clone.userData.realvirtual).toBeUndefined();
    }
    expect(sceneRow(f.unpaired, f.ctx).types).toEqual([]);
    expect(sceneRow(f.unpaired.children[0], f.ctx).types).toEqual([]);
    expect(sceneRow(f.clone, f.ctx).types).toEqual(['Primitive', 'MU', 'BoxCollider']);
  });

  it('includes paired copies in category and label rows and their matching counts', () => {
    const f = fixture();
    const counts = collectTypeCounts(f.scene, f.ctx);
    for (const type of sceneRow(f.template, f.ctx).types) {
      const { category, label } = categoryOf(type);
      for (const filter of [`cat:${category}`, `cat:${category}/${label}`] as HierarchyFilterId[]) {
        const rows = collectTypeRows(f.scene, filter, f.ctx);
        expect(rows.some(row => row.object === f.template)).toBe(true);
        expect(rows.some(row => row.object === f.clone)).toBe(true);
        expect(rows.some(row => row.object === f.unpaired)).toBe(false);
        expect(filterCount(counts, filter)).toBe(rows.length);
        expect(rows.filter(row => row.runtime)).toHaveLength(rows.filter(row => !row.runtime).length);
      }
    }
    const hidden = { ...f.ctx, hideRuntime: true };
    expect(collectTypeRows(f.scene, 'cat:material-flow', hidden).map(row => row.object))
      .toEqual([f.template, f.template.children[0]]);
    expect(filterCount(collectTypeCounts(f.scene, hidden), 'cat:material-flow')).toBe(2);
  });

  it('reads current template types after reparenting, without inferring a template for unpaired nodes', () => {
    const f = fixture();
    const moved = new Object3D(); f.scene.add(moved); moved.attach(f.clone.children[0]);
    f.template.children[0].userData.realvirtual = { Grip: {} };
    expect(sceneRow(moved.children[0], f.ctx).types).toEqual(['Grip']);
    expect(collectTypeRows(f.scene, 'cat:robotics/Grips', f.ctx).map(row => row.object))
      .toEqual([f.template.children[0], moved.children[0]]);
    expect(sceneRow(f.unpaired.children[0], f.ctx).types).toEqual([]);
  });

  it('applies component visibility policy to template and copy alike', () => {
    const f = fixture();
    const release = setViewLockPolicy({ hiddenComponentTypes: ['Primitive', 'MU', 'BoxCollider'] });
    try {
      expect(sceneRow(f.clone, f.ctx).types).toEqual([]);
      expect(collectTypeRows(f.scene, 'cat:material-flow', f.ctx)).toEqual([]);
      expect(filterCount(collectTypeCounts(f.scene, f.ctx), 'cat:material-flow')).toBe(0);
    } finally { release(); }
  });
});
