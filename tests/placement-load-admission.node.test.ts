// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { Object3D } from 'three';
import { PlacementLoad } from '../src/core/engine/rv-placement-load';
import type { PlacementInstancer } from '../src/core/engine/rv-placement-instancer';
import type { PlacementSwitchLifecycle } from '../src/core/engine/rv-placement-switch';

it('checks blocked ancestors for build admission without masking the target of a superseding enable', () => {
  const parent = new Object3D(), child = new Object3D();
  parent.add(child);
  child.userData.realvirtual = { AssetReference: { assetId: 'tool' } };
  const owner = { _deferredEntries: new Map(), _instanceByOcc: new Map() };
  const load = new PlacementLoad(owner as unknown as PlacementInstancer);
  const blocked = new Set([parent]);
  load.runtime = { blocked } as unknown as PlacementSwitchLifecycle;
  const entry = { node: child, occurrence: 'p/tool' };
  expect(load.enabledOf(entry)).toBe(true);
  expect(load.enabledOf(entry, true)).toBe(false);
  blocked.clear();
  expect(load.enabledOf(entry, true)).toBe(true);
  load._enabledAssignments = new Map([['p/tool', false]]);
  expect(load.enabledOf(entry)).toBe(false);
  expect(load.enabledOf(entry, true)).toBe(false);
});
