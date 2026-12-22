// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import '../src/core/engine/rv-source';
import '../src/core/engine/rv-sink';
import { getMaterialFlow } from '../src/core/material-flow/registry';
import { getComponentInstances, getRegisteredFactories } from '../src/core/engine/rv-component-registry';
import { registerAllBehaviors } from '../src/core/behaviors';
import { addSignal, attachDriveBehaviorByCode } from '../src/core/engine/rv-signal-construction';
import { physics2dRegistry } from '../src/core/engine/rv-physics2d-registry';
import { getDefaultPathNetwork } from '../src/core/engine/rv-path-network';
import { materialFlowFeatureHost, workingPayloadNode } from './helpers/material-flow-feature-host';

const settle = async (): Promise<void> => { await Promise.resolve(); await Promise.resolve(); };

describe('lazy material-flow behavior lifetimes (plan-2667)', () => {
  it.each([
    ['Conveyor', 'conveyor'], ['Turntable', 'turntable'],
    ['ChainTransferUnit', 'chain-transfer'], ['OverheadConveyor', 'overhead-conveyor'],
  ])('%s binds main model and placement once, releases and rebinds without duplicate signals', async (type, id) => {
    const f = materialFlowFeatureHost(type);
    try {
      expect(f.manager.count).toBe(0);
      await f.features.ensureForComponentTypes([type]); await settle();
      const plugin = f.plugins.get(id)!;
      expect(f.manager.activeCount).toBe(2);
      expect(f.bound.mock.calls.map(([node]) => node)).toEqual([f.root, f.placement]);
      const runSignal = type === 'OverheadConveyor' ? 'OverheadConveyor.Run' : 'Flow.Run';
      const signals = () => {
        const paths: string[] = [];
        f.registry.forEachNode((path, node) => { if (node.name === runSignal) paths.push(path); });
        return paths.sort();
      };
      const assertWorking = (nodes = [f.root, f.placement]) => {
        for (const node of nodes) {
          expect(node.userData.realvirtual[`${type}Behavior`]).toBeDefined();
          const records = node.userData.realvirtual.__BehaviorSignals;
          expect(records.filter((record: { Name: string }) => record.Name.endsWith(runSignal))).toHaveLength(1);
          const path = f.registry.getPathForNode(node)!;
          expect(f.host.statisticsManager.get(path)).toBeDefined();
          if (type === 'Conveyor' || type === 'Turntable') {
            const belt = node.getObjectByName('Transport-Z')!;
            expect(f.registry.getByPath('Drive_Simple', f.registry.getPathForNode(belt)!)).toBeDefined();
          }
          if (type === 'Turntable') {
            const rotary = node.getObjectByName('Drive-Rot-Y')!;
            expect(f.registry.getByPath('Drive_DestinationMotor', f.registry.getPathForNode(rotary)!)).toBeDefined();
            expect(physics2dRegistry.motionOf(node.getObjectByName('Transport-Z')!)).toBe(rotary);
          }
          if (type === 'ChainTransferUnit') {
            expect(physics2dRegistry.motionOf(node.getObjectByName('Transport-X')!)).toBe(node.getObjectByName('Drive-Lin-Y'));
          }
          if (type === 'OverheadConveyor') {
            expect(getDefaultPathNetwork().get(node.getObjectByName('Path')!.userData.realvirtual.Path.id)).toBeTruthy();
            expect(node.getObjectByName('Carrier-1')!.position.length()).toBeGreaterThan(0);
          }
        }
      };
      const assertReleased = (nodes = [f.root, f.placement]) => {
        expect(f.host.statisticsManager.size).toBe(0);
        expect(f.signalStore.size).toBe(0);
        expect([...f.signalStore.listenerCounts().values()].every(count => count === 0)).toBe(true);
        for (const node of nodes) {
          expect(node.userData.realvirtual[`${type}Behavior`]).toBeUndefined();
          expect(node.userData.realvirtual.__BehaviorSignals).toBeUndefined();
          expect(node.getObjectByName('Signals')).toBeUndefined();
          node.traverse(child => {
            const path = f.registry.getPathForNode(child)!;
            expect(f.registry.getByPath('Drive_Simple', path)).toBeFalsy();
            expect(f.registry.getByPath('Drive_DestinationMotor', path)).toBeFalsy();
            expect(getComponentInstances(child).filter(component => /RVDrive(Simple|DestinationMotor)/.test(component.constructor.name))).toEqual([]);
            expect(physics2dRegistry.motionOf(child)).toBeNull();
          });
          if (type === 'OverheadConveyor') expect(getDefaultPathNetwork().get(node.getObjectByName('Path')!.userData.realvirtual.Path.id)).toBeNull();
        }
      };
      const initialSignals = signals();
      expect(initialSignals).toHaveLength(2);
      assertWorking();
      f.host.emit('layout-content-added', { root: f.placement });
      f.host.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [f.root] });
      expect(f.bound).toHaveBeenCalledTimes(2);
      plugin.onDeactivate?.(f.viewer);
      await settle();
      expect(f.manager.count).toBe(0); expect(f.manager.activeCount).toBe(0);
      expect(f.disposed).toHaveBeenCalledTimes(2); expect(signals()).toEqual([]);
      assertReleased();
      plugin.onDeactivate?.(f.viewer); await settle(); assertReleased();
      plugin.onActivate?.(f.viewer); await settle();
      expect(f.manager.activeCount).toBe(2); expect(f.bound).toHaveBeenCalledTimes(4);
      expect(signals()).toEqual(initialSignals);
      assertWorking();
      delete f.placement.userData.realvirtual[type];
      f.host.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [f.placement] });
      expect(f.manager.activeCount).toBe(1);
      f.placement.userData.realvirtual[type] = {};
      f.host.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [f.placement] });
      expect(f.manager.activeCount).toBe(2); expect(signals()).toEqual(initialSignals);
      const late = workingPayloadNode('Late', type);
      late.userData.realvirtual.LayoutObject = { Label: 'Late' };
      f.root.add(late); f.index();
      f.host.emit('layout-content-added', { root: late });
      f.host.emit('layout-content-added', { root: late });
      expect(f.manager.activeCount).toBe(3);
      for (let cycle = 0; cycle < 2; cycle++) {
        f.clear(); await settle(); expect(f.manager.activeCount).toBe(0);
        assertReleased([f.root, f.placement, late]);
        f.reload(); await settle(); expect(f.manager.activeCount).toBe(3);
        expect(signals()).toHaveLength(3);
        assertWorking([f.root, f.placement, late]);
        for (const node of [f.root, f.placement, late]) {
          const records = node.userData.realvirtual.__BehaviorSignals;
          expect(records.filter((record: { Name: string }) => record.Name.endsWith(runSignal))).toHaveLength(1);
        }
      }
    } finally { f.dispose(); }
  });

  it.each(['authoring', 'gated', 'activating'] as const)('holds %s discovery without setup mutations until logic activation', async hold => {
    const f = materialFlowFeatureHost('Conveyor');
    f.host.currentModelSource.preserveAuthoringHierarchy = hold === 'authoring';
    f.host.logicRunState = hold === 'authoring' ? 'active' : hold;
    const before = JSON.stringify(f.root.toJSON());
    try {
      await f.features.ensureForComponentTypes(['Conveyor']); await settle();
      f.host.emit('layout-content-added', { root: f.placement });
      f.host.emit('editor-structure-changed', { source: 'asset-editor', rebuiltRoots: [f.root] });
      f.manager.dispatchPlaced(f.placement);
      expect(f.manager.bindPayloadType(f.root, 'Conveyor')).toBe(false);
      expect(f.manager.activeCount).toBe(0);
      expect(f.bound).not.toHaveBeenCalled();
      expect(f.signalStore.size).toBe(0);
      expect(JSON.stringify(f.root.toJSON())).toBe(before);
      f.host.currentModelSource.preserveAuthoringHierarchy = false;
      f.host.logicRunState = 'active';
      f.host.emit('model-logic-activated', undefined); await settle();
      expect(f.manager.activeCount).toBe(2);
      expect(f.bound.mock.calls.map(([node]) => node)).toEqual([f.root, f.placement]);
      f.host.emit('layout-content-added', { root: f.placement });
      expect(f.bound).toHaveBeenCalledTimes(2);
      expect(f.root.userData.realvirtual.ConveyorBehavior).toBeDefined();
      expect(f.placement.userData.realvirtual.ConveyorBehavior).toBeDefined();
    } finally { f.dispose(); }
  });

  it('stops a running real Conveyor drive and disposes created controls on deactivate and clear', async () => {
    const f = materialFlowFeatureHost('Conveyor');
    const belt = f.root.getObjectByName('Transport-Z')!;
    const drive = f.host.drives.find(drive => drive.node === belt)!;
    const beltPath = f.registry.getPathForNode(belt)!;
    try {
      await f.features.ensureForComponentTypes(['Conveyor']); await settle();
      const plugin = f.plugins.get('conveyor')!;
      let previousComponent: unknown;
      let initialPaths: string[] | undefined;
      for (const teardown of ['deactivate', 'clear'] as const) {
        const component = f.registry.getByPath('Drive_Simple', beltPath);
        expect(component).toBeDefined(); expect(component).not.toBe(previousComponent);
        const paths = [...f.signalStore.getAllPaths().keys()].sort();
        if (initialPaths) expect(paths).toEqual(initialPaths); else initialPaths = paths;
        f.manager.tick(1 / 60); drive.update(1 / 60);
        expect(drive.jogForward).toBe(true);
        expect(drive.currentSpeed).toBeGreaterThan(0);
        const position = drive.currentPosition;
        if (teardown === 'deactivate') plugin.onDeactivate?.(f.viewer); else f.clear();
        await settle();
        expect(drive.jogForward).toBe(false); expect(drive.jogBackward).toBe(false);
        expect(drive.currentSpeed).toBe(0);
        drive.update(1 / 60); expect(drive.currentPosition).toBe(position);
        expect(f.registry.getByPath('Drive_Simple', beltPath)).toBeFalsy();
        expect(getComponentInstances(belt)).not.toContain(component);
        expect(belt.userData.realvirtual?.Drive_Simple).toBeUndefined();
        expect(f.signalStore.getAllPaths().size).toBe(0);
        expect(f.signalStore.listenerCounts().size).toBe(0);
        previousComponent = component;
        if (teardown === 'deactivate') plugin.onActivate?.(f.viewer); else f.reload();
        await settle();
        expect(f.manager.activeCount).toBe(2);
        expect([...f.signalStore.getAllPaths().keys()].sort()).toEqual(initialPaths);
      }
    } finally { f.dispose(); }
  });

  it('retains existing drive controls, signal leaves and authored markers on feature release', async () => {
    const f = materialFlowFeatureHost('Conveyor');
    const belt = f.root.getObjectByName('Transport-Z')!;
    const path = f.registry.getPathForNode(belt)!;
    const forward = addSignal(belt, 'Transport.Forward', 'PLCOutputBool', f.signalStore, f.registry);
    const backward = addSignal(belt, 'Transport.Backward', 'PLCOutputBool', f.signalStore, f.registry);
    const existing = attachDriveBehaviorByCode({ signalStore: f.signalStore, registry: f.registry, scene: f.host.scene },
      belt, 'Drive_Simple', { Forward: forward, Backward: backward })!;
    f.root.userData.realvirtual.ConveyorBehavior = { Authored: true };
    try {
      await f.features.ensureForComponentTypes(['Conveyor']); await settle();
      expect(f.registry.getByPath('Drive_Simple', path)).toBe(existing);
      f.plugins.get('conveyor')!.onDeactivate?.(f.viewer); await settle();
      expect(f.registry.getByPath('Drive_Simple', path)).toBe(existing);
      expect(getComponentInstances(belt)).toContain(existing);
      for (const signal of [forward, backward]) {
        expect(f.registry.getNode(signal.path)).toBe(signal.node);
        expect(f.signalStore.getByPath(signal.path)).toBe(false);
        expect(signal.node.parent?.parent).toBe(belt);
      }
      expect(f.root.userData.realvirtual.ConveyorBehavior.Authored).toBe(true);
    } finally { existing.dispose?.(); f.dispose(); }
  });

  it.each([['Source', 'source'], ['Sink', 'sink']])('%s retains its engine factory and eager shell without a lazy feature (D9 alpha)', async (type, id) => {
    const f = materialFlowFeatureHost(type), factory = getRegisteredFactories().get(type);
    try {
      registerAllBehaviors(f.manager);
      expect(f.manager.ids()).toContain(type);
      expect(getMaterialFlow(type)?.models).toContain(`*${type}*`);
      expect(getMaterialFlow(type)?.des).toBeDefined();
      expect(f.features.statuses().some(row => row.id === id)).toBe(false);
      expect(f.features.pendingFeatureForComponentType(type)).toBeNull();
      const count = f.manager.count;
      await f.features.ensureForComponentTypes([type]); await settle();
      expect(getRegisteredFactories().get(type)).toBe(factory);
      expect(factory).toBeDefined(); expect(f.manager.count).toBe(count);
      expect(f.plugins.has(id)).toBe(false);
      // A2: continuous payload dispatch must not create another engine-owned driver.
      expect(f.manager.activeCount).toBe(0); expect(f.bound).not.toHaveBeenCalled();
      f.clear(); f.reload(); await settle(); expect(f.manager.activeCount).toBe(0);
      expect(f.manager.ids()).toContain(type);
    } finally { f.dispose(); }
  });
});
