// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { it, expect } from 'vitest';
import { Group } from 'three';
import { registerComponentSchema, registerCapabilities, materialIsContentOf } from '../src/core/engine/rv-component-registry';
import { contentOwnerOf } from '../src/core/editor/rv-material-content-owner';

it('defaults false, resolves dedup keys, and gives exact registrations precedence', () => {
  registerComponentSchema('ContentCapabilityTest', {}, { materialIsContent: true });
  expect(materialIsContentOf('UnknownContentCapabilityTest')).toBe(false);
  expect(materialIsContentOf('ContentCapabilityTest_2')).toBe(true);
  registerCapabilities('ContentCapabilityTest_2', { materialIsContent: false });
  expect(materialIsContentOf('ContentCapabilityTest_2')).toBe(false);
  const owner = new Group(), child = new Group(); owner.add(child);
  owner.userData.realvirtual = { ContentCapabilityTest_3: {} };
  expect(contentOwnerOf(child)).toBe(owner);
  expect(contentOwnerOf(owner)).toBe(owner);
  expect(contentOwnerOf(new Group())).toBeNull();
});
