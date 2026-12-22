// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * In the asset editor a parametric family INSIDE a placed asset is baked content
 * (its `_Parts` are stripped by the pre-bake hook). `editor.setParametricParams`
 * regenerated it anyway and failed with "family has no _Parts child", leaving a
 * "local changes" banner (nighttest 2026-11-08, DemoParametricGantry). The
 * command must refuse such a family before any op is recorded; the family of the
 * open document itself stays editable.
 */
import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { setParametricParamsImpl } from '../src/core/editor/rv-parametric-command';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';

const family = () => ({ ParametricComponent: { ApiVersion: 1, Code: '', Values: { L: 20 }, Params: [
  { Name: 'L', Label: 'Length', Type: 'number', Min: 10, Max: 100, Step: 1, Default: 20 },
] } });

function scene() {
  const root = new Object3D(); root.name = 'Doc';
  const placement = new Object3D(); placement.name = 'LoadingGantry';
  placement.userData.realvirtual = { AssetReference: { assetId: 'pallethandling-loadinggantry' } };
  const placed = new Object3D(); placed.name = 'Gantry'; placed.userData.realvirtual = family();
  const own = new Object3D(); own.name = 'OwnGantry'; own.userData.realvirtual = family();
  root.add(placement, own); placement.add(placed);
  const byPath = new Map<string, Object3D>([
    ['/LoadingGantry', placement], ['/LoadingGantry/Gantry', placed], ['/OwnGantry', own],
  ]);
  const byAddress = new Map<string, Object3D>([['#placed', placed], ['#own', own]]);
  const registry = {
    getNode: (p: string) => byPath.get(p) ?? null,
    getNodeExact: (p: string) => byPath.get(p) ?? null,
    getPathForNode: (n: Object3D) => [...byPath].find(([, v]) => v === n)?.[0] ?? null,
    getNodeByAddress: (id: string, occ: string) => byAddress.get(`${occ}#${id}`) ?? null,
  };
  const ctx = { viewer: { registry }, origin: 'ui' } as unknown as CommandContext;
  return { ctx };
}

describe('editor.setParametricParams and placed content', () => {
  it('refuses a family inside a placed asset with an actionable reason', () => {
    const { ctx } = scene();
    const r = setParametricParamsImpl.enabled!(ctx, { address: '#placed', values: '{"L":30}' });
    expect(r).toMatchObject({ reason: expect.stringMatching(/placed asset.*Layout Planner/) });
  });

  it('keeps a family of the open document editable', () => {
    const { ctx } = scene();
    expect(setParametricParamsImpl.enabled!(ctx, { address: '#own', values: '{"L":30}' })).toBe(true);
  });
});
