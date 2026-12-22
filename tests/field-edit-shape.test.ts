// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { head, makeRenameFixture, node } from './helpers/signal-rename-fixture';

afterEach(() => vi.unstubAllGlobals());

describe('field history preserves authored component shape', () => {
  it.each([false, true])('restores an empty scope marker before syncing undo (gate=%s)', async gate => {
    vi.stubGlobal('__RV_RELEASED_GATES__', gate ? ['signals.placementLocal'] : []);
    const f = makeRenameFixture(root => node('P', root, { InstanceScope: {}, IntegratedReference: {} }));
    const before = JSON.stringify(f.root.toJSON());
    await f.asset.applyOp({ ...head(), kind: 'setField', nodePath: 'Asset/P', componentType: 'InstanceScope',
      fieldName: 'PrefixNode', value: null, prev: undefined });
    await f.asset.undo();
    expect(JSON.stringify(f.root.toJSON())).toBe(before);
    expect(f.registry.getNode('Asset/P')!.userData.realvirtual.InstanceScope).toEqual({});
  });

  it.each([false, true])('restores component and field key positions across unset undo/redo (gate=%s)', async gate => {
    vi.stubGlobal('__RV_RELEASED_GATES__', gate ? ['signals.placementLocal'] : []);
    const f = makeRenameFixture(root => node('P', root, {
      InstanceScope: { PrefixNode: null }, IntegratedReference: {}, Other: { First: 1, Middle: 2, Last: 3 },
    }));
    const before = JSON.stringify(f.root.toJSON());
    await f.asset.withTransaction('Reset fields', async () => {
      await f.asset.applyOp({ ...head(), kind: 'unsetField', nodePath: 'Asset/P', componentType: 'InstanceScope', fieldName: 'PrefixNode', prev: null });
      await f.asset.applyOp({ ...head(), kind: 'unsetField', nodePath: 'Asset/P', componentType: 'Other', fieldName: 'Middle', prev: 2 });
    });
    const after = JSON.stringify(f.root.toJSON());
    await f.asset.undo(); expect(JSON.stringify(f.root.toJSON())).toBe(before);
    await f.asset.redo(); expect(JSON.stringify(f.root.toJSON())).toBe(after);
  });
});
