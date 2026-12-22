// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { collectTypeCounts, flattenSceneRows, sceneRow, type SceneRowContext } from '../src/core/hmi/hierarchy-rows';

function fixture() {
  const scene = new Scene();
  const pallet = new Object3D(); pallet.name = 'Pallet_0';
  pallet.userData._muSelectable = true;
  const cartons = new Object3D(); cartons.name = 'Cartons';
  const carton = new Object3D(); carton.name = 'Carton_1';
  carton.userData._muSelectable = true;
  const helper = new Object3D(); helper.name = 'Runtime_helper';
  scene.add(pallet, helper);
  pallet.add(cartons);
  cartons.add(carton);
  const paths = new Map<Object3D, string>([[pallet, '__mu#0'], [carton, '__mu#1']]);
  const ctx: SceneRowContext = {
    getPathForNode: node => paths.get(node) ?? null,
    modelRoot: null, overlay: null, hideRuntime: true,
  };
  const expanded = new Set([scene.uuid, pallet.uuid, cartons.uuid]);
  return { scene, pallet, cartons, carton, helper, ctx, expanded };
}

describe('selectable runtime copy loads in the hierarchy (plan-2714)', () => {
  it('keeps structural groups and their loads reachable while hiding unrelated runtime helpers', () => {
    const f = fixture();
    const rows = flattenSceneRows(f.scene, f.expanded, f.ctx);
    expect(rows.map(row => row.rowKey)).toEqual([
      f.scene.uuid, f.pallet.uuid, f.cartons.uuid, f.carton.uuid,
    ]);
    expect(sceneRow(f.cartons, f.ctx)).toMatchObject({ runtime: true, path: null });
    expect(sceneRow(f.carton, f.ctx)).toMatchObject({ runtime: false, path: '__mu#1' });
  });

  it('shows all runtime helpers when the hide toggle is off', () => {
    const f = fixture();
    const rows = flattenSceneRows(f.scene, f.expanded, { ...f.ctx, hideRuntime: false });
    expect(rows.map(row => row.rowKey)).toEqual([
      f.scene.uuid, f.pallet.uuid, f.cartons.uuid, f.carton.uuid, f.helper.uuid,
    ]);
    expect(sceneRow(f.helper, f.ctx)).toMatchObject({ runtime: true, path: null });
  });

  it('counts structural groups and the load subtree in totals and search matches', () => {
    const f = fixture();
    const detail = new Object3D(); detail.name = 'Carton_1_detail';
    f.carton.add(detail);
    expect(collectTypeCounts(f.scene, f.ctx)).toMatchObject({ total: 4, runtimeHidden: 2 });
    expect(collectTypeCounts(f.scene, f.ctx, { term: 'Cartons' }))
      .toMatchObject({ total: 1, runtimeHidden: 2 });
    expect(collectTypeCounts(f.scene, f.ctx, { term: 'Carton_1' }))
      .toMatchObject({ total: 2, runtimeHidden: 2 });
    expect(collectTypeCounts(f.scene, { ...f.ctx, hideRuntime: false }))
      .toMatchObject({ total: 6, runtimeHidden: 0 });
    expect(sceneRow(detail, f.ctx)).toMatchObject({ runtime: true, path: null });
  });

  it('requires a selectable ancestor rather than a marker on the runtime node itself', () => {
    const f = fixture();
    f.helper.userData._muSelectable = true;
    expect(flattenSceneRows(f.scene, f.expanded, f.ctx).map(row => row.rowKey))
      .not.toContain(f.helper.uuid);
    expect(collectTypeCounts(f.scene, f.ctx)).toMatchObject({ total: 3, runtimeHidden: 2 });
  });
});
