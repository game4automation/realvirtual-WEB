// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { getComponentInstances, removeComponentInstance, setComponentInstance } from '../src/core/engine/rv-component-instances';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { recordResolvedReference, resolvedReferenceHolders, resolvedReferences } from '../src/core/engine/rv-resolved-reference-holders';

describe('component instance removal', () => {
  it.each([true, false])('clears retained references for a removed instance (first: %s)', (first) => {
    const node = new Object3D();
    const instance = {};
    const other = {};
    const registry = new NodeRegistry();
    setComponentInstance(node, first ? instance : other);
    setComponentInstance(node, first ? other : instance);
    recordResolvedReference(instance, registry, node, 'Test', { target: new Object3D() });
    const weak = resolvedReferences.get(instance)!.weak;
    expect(resolvedReferenceHolders.has(weak)).toBe(true);

    removeComponentInstance(node, instance);

    expect(resolvedReferences.has(instance)).toBe(false);
    expect(resolvedReferenceHolders.has(weak)).toBe(false);
    expect(getComponentInstances(node)).toEqual([other]);
    expect(node.userData._rvComponentInstance).toBe(other);
    removeComponentInstance(node, other);
  });
});
