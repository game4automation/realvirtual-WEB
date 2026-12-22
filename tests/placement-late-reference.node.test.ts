// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { queueLateComponentRef } from '../src/core/engine/rv-component-registry';
import { cancelLateComponentRefs } from '../src/core/params/rv-param-placement-refs';
import { NodeRegistry, type ComponentRef, type RefResolution, type ResolvedRef } from '../src/core/engine/rv-node-registry';
import { resolvedReferences } from '../src/core/engine/rv-resolved-reference-holders';

afterEach(() => vi.restoreAllMocks());

it('ignores a cancelled late callback when the same authored reference is queued again', () => {
  const registry = new NodeRegistry();
  const owner = new Object3D();
  const target = new Object3D();
  const ref: ComponentRef = { type: 'ComponentReference', address: 'p#target', componentType: 'Drive' };
  const pending: RefResolution = { status: 'pending', address: 'p#target', occurrence: 'p', blocking: target };
  const resolved: ResolvedRef = { status: 'resolved', node: target, address: 'p#target', via: 'address' };
  const arrivals: Array<() => void> = [];
  const drops: Array<() => void> = [];
  vi.spyOn(registry, 'resolveRef').mockReturnValue(pending);
  vi.spyOn(registry, 'whenResolved').mockImplementation((_owner, _ref, arrive, drop) => {
    arrivals.push(() => arrive(target, resolved));
    drops.push(() => drop?.('unloaded'));
    return pending;
  });
  const instance = { node: owner, MasterDrive: null, reapplyConfig: vi.fn() };
  queueLateComponentRef(instance, 'MasterDrive', ref, registry, owner, owner);
  cancelLateComponentRefs(instance);
  queueLateComponentRef(instance, 'MasterDrive', ref, registry, owner, owner);
  const resolve = vi.spyOn(registry, 'resolve').mockReturnValue({ component: target });
  arrivals[0](); drops[0]();
  expect(resolve).not.toHaveBeenCalled();
  expect(instance.MasterDrive).toBeNull();
  arrivals[1]();
  expect(instance.MasterDrive).toBe(target);
  expect(instance.reapplyConfig).toHaveBeenCalledExactlyOnceWith('MasterDrive');
  expect(resolvedReferences.get(instance)?.fields.get('MasterDrive')?.has(target)).toBe(true);
});

it('keeps ordinary pending-reference delivery when no placement rebind cancels it', () => {
  const registry = new NodeRegistry();
  const owner = new Object3D();
  const target = new Object3D();
  const ref: ComponentRef = { type: 'ComponentReference', address: 'p#target', componentType: 'Drive' };
  const pending: RefResolution = { status: 'pending', address: 'p#target', occurrence: 'p', blocking: target };
  const resolved: ResolvedRef = { status: 'resolved', node: target, address: 'p#target', via: 'address' };
  let arrive: () => void = () => { throw new Error('No pending callback registered'); };
  vi.spyOn(registry, 'resolveRef').mockReturnValue(pending);
  vi.spyOn(registry, 'whenResolved').mockImplementation((_owner, _ref, onResolved) => {
    arrive = () => onResolved(target, resolved);
    return pending;
  });
  vi.spyOn(registry, 'resolve').mockReturnValue({ component: target });
  const instance = { node: owner, MasterDrive: null, reapplyConfig: vi.fn() };
  queueLateComponentRef(instance, 'MasterDrive', ref, registry, owner, owner);
  arrive();
  expect(instance.MasterDrive).toBe(target);
  expect(instance.reapplyConfig).toHaveBeenCalledExactlyOnceWith('MasterDrive');
});

it('cancelling a declared switch field preserves pending delivery for the other fields', () => {
  const registry = new NodeRegistry(), owner = new Object3D(), target = new Object3D();
  const pending: RefResolution = { status: 'pending', address: 'p#target', occurrence: 'p', blocking: target };
  const resolved: ResolvedRef = { status: 'resolved', node: target, address: 'p#target', via: 'address' };
  const arrivals: Array<() => void> = [];
  vi.spyOn(registry, 'resolveRef').mockReturnValue(pending);
  vi.spyOn(registry, 'whenResolved').mockImplementation((_owner, _ref, arrive) => {
    arrivals.push(() => arrive(target, resolved)); return pending;
  });
  vi.spyOn(registry, 'resolve').mockReturnValue({ component: target });
  const instance = { node: owner, MasterDrive: null, OtherDrive: null, reapplyConfig: vi.fn() };
  for (const field of ['MasterDrive', 'OtherDrive']) {
    queueLateComponentRef(instance, field,
      { type: 'ComponentReference', address: 'p#target', componentType: 'Drive' }, registry, owner, owner);
  }
  cancelLateComponentRefs(instance, ['MasterDrive']);
  arrivals.forEach(arrive => arrive());
  expect(instance.MasterDrive).toBeNull(); expect(instance.OtherDrive).toBe(target);
  expect(instance.reapplyConfig).toHaveBeenCalledExactlyOnceWith('OtherDrive');
});
