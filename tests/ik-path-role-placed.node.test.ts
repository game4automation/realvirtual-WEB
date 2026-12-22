// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// @vitest-environment node

/**
 * plan-2585 9.7 (gate R1 finding 2, R2 finding 2): `IKPath.Role` is never written into placed
 * content - that would be an override (plan-2580, node-identity 9). ONE check in the shared
 * field write path (`componentFieldRefusal`, used by the scene commands and by the asset
 * editor's `editor.setField`, hence also by `web_execute`) refuses it for directly and nested
 * placed content and inside an `AssetOverrides` patch; in the owning document it is writable.
 * The Inspector shows the field read-only there (`readOnlyFields`, inspector-editors 8).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { componentFieldRefusal } from '../src/core/engine/rv-component-registry';
import { IKPATH_ROLE_PLACED_REFUSAL, placedReadOnlyFields, registerIkPathRoleWriteRule } from '../src/core/hmi/rv-ikpath-role-rule';

beforeEach(() => { installWorkObjectRig(); registerIkPathRoleWriteRule(); });
afterEach(() => { disposeWorkObjectRigs(); vi.restoreAllMocks(); });

describe('IKPath.Role write rule (plan-2585)', () => {
  it('editable in the owning document', () => {
    const h = workobjectRig();
    const context = { registry: h.registry, node: h.path.node };
    expect(componentFieldRefusal('IKPath', {}, { Role: 'Sample' }, '', context)).toBeUndefined();
    expect(placedReadOnlyFields(h.registry, h.path.node, 'IKPath')).toEqual([]);
  });

  it.each(['outer', 'outer/inner'])('refused in placed content (occurrence %s), read-only in the Inspector', occurrence => {
    const h = workobjectRig();
    vi.spyOn(h.registry, 'docOccurrenceOf').mockReturnValue(occurrence);
    const context = { registry: h.registry, node: h.path.node };
    expect(componentFieldRefusal('IKPath', {}, { Role: 'Sample' }, '', context)).toBe(IKPATH_ROLE_PLACED_REFUSAL);
    expect(componentFieldRefusal('IKPath_2', {}, { Role: 'Program' }, '', context)).toBe(IKPATH_ROLE_PLACED_REFUSAL);
    // Other IKPath fields keep their own rules.
    expect(componentFieldRefusal('IKPath', {}, { SpeedOverride: 0.5 }, '', context)).toBeUndefined();
    expect(placedReadOnlyFields(h.registry, h.path.node, 'IKPath')).toEqual(['Role']);
    expect(placedReadOnlyFields(h.registry, h.path.node, 'IKPath_2')).toEqual(['Role']);
    expect(placedReadOnlyFields(h.registry, h.path.node, 'RobotIK')).toEqual([]);
  });

  it('refuses Role inside an AssetOverrides patch, also nested; unrelated patches pass', () => {
    const nested = { byAddress: { '#outer': { AssetOverrides: { byAddress: { '#path': { IKPath: { Role: 'Program' } } } } } } };
    expect(componentFieldRefusal('AssetOverrides', {}, nested)).toBe(IKPATH_ROLE_PLACED_REFUSAL);
    expect(componentFieldRefusal('AssetOverrides', {}, { byAddress: { '#path': { IKPath_2: { Role: 'Sample' } } } }))
      .toBe(IKPATH_ROLE_PLACED_REFUSAL);
    expect(componentFieldRefusal('AssetOverrides', {}, { byAddress: { '#path': { IKPath: { SpeedOverride: 0.5 } } } }))
      .toBeUndefined();
  });

  it('accepts only the two canonical values', () => {
    const h = workobjectRig();
    const context = { registry: h.registry, node: h.path.node };
    expect(componentFieldRefusal('IKPath', {}, { Role: 'Demo' }, '', context)).toBeDefined();
  });
});
