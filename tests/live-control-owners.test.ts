// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVDrive } from '../src/core/engine/rv-drive';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import '../src/core/engine/rv-drive-follow-position';
import {
  claimLiveControl,
  clearLiveControl,
  isAnyLiveControlled,
  isSignalLiveControlled,
  liveControlOwners,
  liveControlledCount,
  releaseLiveControl,
  resetSlotAuthority,
  setSignalLiveControlled,
  subscribeLiveControl,
} from '../src/core/engine/rv-slot-authority';

const managers: SignalBindingManager[] = [];
const target = 'Axis.Position';
const source = 'PLC.Position';
const interfaceOwner = 'interface:robot';

function fixture() {
  const store = new SignalStore();
  const registry = new NodeRegistry();
  const node = new Object3D();
  node.name = 'Axis';
  node.userData.realvirtual = { Drive: {}, Drive_FollowPosition: {} };
  new Scene().add(node);
  registry.registerNode('Axis', node);
  const drive = new RVDrive(node);
  drive.initDrive();
  registry.register('Drive', 'Axis', drive);
  const component = {
    Position: 'Axis/Position', CurrentPosition: 'Axis/CurrentPosition',
    Enable: 'Axis/Enable', liveControlled: false,
  };
  registry.register('Drive_FollowPosition', 'Axis', component);
  store.register(target, 'Axis/Position', 0, 'PLCOutputFloat');
  store.register('Axis.CurrentPosition', 'Axis/CurrentPosition', 0, 'PLCInputFloat');
  store.register('Axis.Enable', 'Axis/Enable', false, 'PLCOutputBool');
  store.register(source, `__iface__/${source}`, 12, 'PLCOutputFloat');
  store.registerSignalProvider({ interfaceId: 'plc', signal: source }, true);
  const manager = new SignalBindingManager(store, registry);
  managers.push(manager);
  manager.bind('Axis', node, {
    slot: 'Position', signal: source, interfaceId: 'plc', direction: 'plcOutput', enabled: true,
  });
  manager.tick(0.02);
  expect(store.get(target)).toBe(12);
  return { store, manager, drive, component };
}

beforeEach(() => resetSlotAuthority());
afterEach(() => {
  for (const manager of managers) manager.dispose();
  managers.length = 0;
  resetSlotAuthority();
});

describe('live-control gate with owners', () => {
  it('stays live while one of two owners remains', () => {
    claimLiveControl(target, 'binding');
    claimLiveControl(target, interfaceOwner);
    expect(liveControlOwners(target)).toEqual(new Set(['binding', interfaceOwner]));
    expect(liveControlledCount()).toBe(1);
    expect(isAnyLiveControlled('Axis.')).toBe(true);
    expect(isAnyLiveControlled('Axis_2.')).toBe(false);

    releaseLiveControl(target, 'binding');
    expect(isSignalLiveControlled(target)).toBe(true);
    expect(liveControlledCount()).toBe(1);
    releaseLiveControl(target, interfaceOwner);
    expect(isSignalLiveControlled(target)).toBe(false);
    expect(liveControlOwners(target).size).toBe(0);
    expect(liveControlledCount()).toBe(0);

    claimLiveControl(target, 'binding');
    claimLiveControl(target, interfaceOwner);
    clearLiveControl();
    expect(liveControlOwners(target).size).toBe(0);
    expect(isAnyLiveControlled('')).toBe(false);
    claimLiveControl(target, interfaceOwner);
    resetSlotAuthority();
    expect(liveControlOwners(target).size).toBe(0);
  });

  it('fires subscribeLiveControl only on the empty <-> non-empty edge', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeLiveControl(target, listener);
    claimLiveControl(target, 'binding');
    claimLiveControl(target, 'binding');
    claimLiveControl(target, interfaceOwner);
    releaseLiveControl(target, 'absent');
    releaseLiveControl(target, 'binding');
    expect(listener.mock.calls).toEqual([[true]]);
    releaseLiveControl(target, interfaceOwner);
    releaseLiveControl(target, interfaceOwner);
    expect(listener.mock.calls).toEqual([[true], [false]]);
    unsubscribe();
    claimLiveControl(target, interfaceOwner);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('lets the binding manager drop its own claim without clearing the interface claim', () => {
    const { manager, drive, component } = fixture();
    claimLiveControl(target, interfaceOwner);
    manager.unbind('Axis', 'Position');
    expect(liveControlOwners(target)).toEqual(new Set([interfaceOwner]));
    expect(drive.liveControlled).toBe(true);
    expect(component.liveControlled).toBe(true);
    manager.unbindAll('Axis');
    expect(liveControlOwners(target)).toEqual(new Set([interfaceOwner]));
    drive.reset();
    expect(drive.liveControlled).toBe(true);

    // Flags follow effective owner edges immediately, even after unbindAll.
    releaseLiveControl(target, interfaceOwner);
    expect(drive.liveControlled).toBe(false);
    expect(component.liveControlled).toBe(false);
    claimLiveControl(target, interfaceOwner);
    expect(drive.liveControlled).toBe(true);
    expect(component.liveControlled).toBe(true);
    claimLiveControl('Axis.Enable', 'remote:session/participant');
    releaseLiveControl(target, interfaceOwner);
    expect(drive.liveControlled).toBe(true);
    expect(component.liveControlled).toBe(true);
    clearLiveControl();
    expect(drive.liveControlled).toBe(false);
    expect(component.liveControlled).toBe(false);
  });

  it('has no priority between owners', () => {
    const owners = ['binding', interfaceOwner, 'interface:second', 'remote:session/participant'];
    for (const survivor of owners) {
      for (const owner of owners) claimLiveControl(target, owner);
      for (const owner of owners) {
        if (owner !== survivor) releaseLiveControl(target, owner);
      }
      expect(liveControlOwners(target)).toEqual(new Set([survivor]));
      expect(isSignalLiveControlled(target)).toBe(true);
      // The legacy wrapper releases only `binding`, regardless of other keys.
      setSignalLiveControlled(target, true);
      setSignalLiveControlled(target, false);
      if (survivor !== 'binding') expect(isSignalLiveControlled(target)).toBe(true);
      releaseLiveControl(target, survivor);
      expect(isSignalLiveControlled(target)).toBe(false);
    }
  });

  it('keeps the signal VALUE when a binding expires while an interface still owns the signal', () => {
    const { store, manager, drive, component } = fixture();
    claimLiveControl(target, interfaceOwner);
    claimLiveControl('Axis.Enable', interfaceOwner);
    const writer = store.createWriter(interfaceOwner, 'interface');
    writer.set(target, 42);
    writer.set('Axis.Enable', true);
    store.setSignalProviderConnected({ interfaceId: 'plc' }, false);
    manager.tick(0.4);
    expect(manager.getBindingLiveness('Axis', 'Position')).toBe('hold');
    // The unlinked Enable slot is normally neutralised during the hold, too.
    expect(store.get('Axis.Enable')).toBe(true);
    manager.tick(0.5);
    expect(manager.getBindingLiveness('Axis', 'Position')).toBe('disconnected');
    expect(liveControlOwners(target)).toEqual(new Set([interfaceOwner]));
    expect(store.get(target)).toBe(42);
    expect(drive.liveControlled).toBe(true);
    expect(component.liveControlled).toBe(true);
    manager.unbindAll('Axis');
    expect(store.get(target)).toBe(42);
    expect(store.get('Axis.Enable')).toBe(true);
  });

  it('does not write a pending relay value into an interface-owned signal', () => {
    const { store, manager } = fixture();
    store.set(source, 91); // Queue while only `binding` owns the target.
    claimLiveControl(target, interfaceOwner);
    const writer = store.createWriter(interfaceOwner, 'interface');
    writer.set(target, 42);
    manager.tick(0.02);
    expect(store.get(target)).toBe(42);

    store.set(source, 92); // Also block enqueue while the interface owns it.
    expect(store.get(target)).toBe(42);
    releaseLiveControl(target, interfaceOwner);
    manager.tick(0.02);
    expect(store.get(target)).toBe(42); // Suppressed values must not be deferred.
    store.set(source, 93);
    manager.tick(0.02);
    expect(store.get(target)).toBe(93);
  });
});
