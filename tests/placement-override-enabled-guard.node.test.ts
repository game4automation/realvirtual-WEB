// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { enabledOverrideRefusal, PLACEMENT_ENABLED_WRITE_REFUSAL } from '../src/core/hmi/placement-write-guards';
import { assetReferenceIdentityKey } from '../src/core/engine/rv-asset-reference';
import { runtimePlacementReferenceKey } from '../src/core/engine/rv-placement-sockets';
import { Object3D } from 'three';

const bag = (ref: Record<string, unknown>) => ({ byAddress: { '#socket': { AssetReference: ref } } });
describe('normalized placement enabled override admission', () => {
  it.each([
    [{ assetId: 'tool' }, { assetId: 'tool', embedded: false, enabled: false }],
    [{ assetId: 'tool', path: 'tool.glb' }, { enabled: false, path: 'tool.glb', assetId: 'tool' }],
    [{ assetId: 'tool', metadata: { a: 1, b: 2 } }, { assetId: 'tool', metadata: { b: 2, a: 1 }, enabled: false }],
    [{ assetId: 'tool', bounds: { min: [0, 0, 0], max: [1, 1, 1] } },
      { assetId: 'tool', bounds: { max: [1, 1, 1], min: [0, 0, 0] }, enabled: false }],
    [{ assetId: 'tool', enabled: false }, { assetId: 'replacement' }],
    [{ assetId: 'tool' }, { assetId: 'replacement', enabled: false }],
  ])('refuses a switch hidden in raw changes: %j -> %j', (before, after) => {
    expect(enabledOverrideRefusal(bag(before), bag(after))).toBe(PLACEMENT_ENABLED_WRITE_REFUSAL);
    expect(enabledOverrideRefusal(bag(after), bag(before))).toBe(PLACEMENT_ENABLED_WRITE_REFUSAL);
  });

  it('shares normalization with socket reconciliation', () => {
    const raw = { enabled: false, metadata: { ignored: true }, embedded: false, path: 'tool.glb', assetId: 'tool' };
    const node = new Object3D(); node.userData.realvirtual = { AssetReference: raw };
    expect(runtimePlacementReferenceKey(node)).toBe(assetReferenceIdentityKey(raw));
    expect(runtimePlacementReferenceKey(node)).toBe(assetReferenceIdentityKey({ assetId: 'tool', path: 'tool.glb' }));
  });

  it('checks nested override patches with the same normalized identity rule', () => {
    const before = { byAddress: { '#inner': { AssetOverrides: bag({ assetId: 'tool' }) } } };
    const after = { byAddress: { '#inner': { AssetOverrides: bag({ assetId: 'tool', embedded: false, enabled: false }) } } };
    expect(enabledOverrideRefusal(before, after)).toBe(PLACEMENT_ENABLED_WRITE_REFUSAL);
  });

  it('allows an effective no-op, a genuine replacement preserving the switch, and attach/detach of disabled references', () => {
    expect(enabledOverrideRefusal(bag({ assetId: 'tool' }), bag({ assetId: 'tool', enabled: true }))).toBeUndefined();
    expect(enabledOverrideRefusal(bag({ assetId: 'tool', enabled: false }), bag({ assetId: 'replacement', enabled: false }))).toBeUndefined();
    expect(enabledOverrideRefusal({ byAddress: {} }, bag({ assetId: 'tool', enabled: false }))).toBeUndefined();
    expect(enabledOverrideRefusal(bag({ assetId: 'tool', enabled: false }), { byAddress: {} })).toBeUndefined();
  });
});
