// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise the Model settings surface with its development gate released.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']));
import { screen, within } from '@testing-library/react';
import { Object3D, Scene } from 'three';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { ConnectionModeController, RVConnectionMode, type ConnectionStartMode } from '../src/core/engine/rv-connection-mode';
import { resolveMainConnectionMode } from '../src/core/engine/rv-connection-mode-resolve';
import { ModelSettingPlacementOwner, CONNECTION_MODE_DUPLICATE, MODEL_SETTING_PLACEMENT_IGNORED } from '../src/core/engine/rv-model-setting-placement';
import { getProblems, reportProblem, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { clearSimStepProblems, readModelSimStepHz, SIM_STEP_PLACEMENT_IGNORED_CODE } from '../src/core/engine/rv-sim-step';
import { findPlacementStepConflicts, reportSimStepProblems } from '../src/core/engine/rv-sim-step-placement';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { modelSettingsFixture } from './helpers/model-settings-fixture';
import { PROBLEM_CODE_CLASSIFICATION } from './helpers/problem-code-classification';

const owners: ModelSettingPlacementOwner[] = [];
const controllers: ConnectionModeController[] = [];
afterEach(() => {
  owners.splice(0).forEach(owner => owner.dispose());
  controllers.splice(0).forEach(controller => controller.clearSignalTakeover());
  clearSimStepProblems();
  resetProblemsForTests();
  vi.restoreAllMocks();
});
const ignored = () => getProblems().filter(problem => problem.code === MODEL_SETTING_PLACEMENT_IGNORED);
const duplicates = () => getProblems().filter(problem => problem.code === CONNECTION_MODE_DUPLICATE);
const flush = async () => { await Promise.resolve(); await Promise.resolve(); };

function rig(ready: Promise<void> = Promise.resolve()) {
  const scene = new Scene(), root = new Object3D(); root.name = 'Main'; scene.add(root);
  const registry = new NodeRegistry(), events = new EventEmitter<ViewerEvents>();
  const host = { connectionState: 'Disconnected' as 'Connected' | 'Disconnected',
    setConnectionState(state: 'Connected' | 'Disconnected') { this.connectionState = state; } };
  const writer = vi.fn(() => true);
  const connectionMode = new ConnectionModeController(host, writer);
  controllers.push(connectionMode);
  const viewer = { currentModelRoot: root as Object3D | null, registry, connectionMode,
    whenSceneReady: vi.fn(() => ready), on: events.on.bind(events), emit: events.emit.bind(events) };
  const add = (parent: Object3D, name: string, components: Record<string, unknown> = {}) => {
    const node = new Object3D(); node.name = name; node.userData.realvirtual = components; parent.add(node);
    registry.registerNode(NodeRegistry.computeNodePath(node), node);
    return node;
  };
  const mode = (node: Object3D, start: ConnectionStartMode = 'PLC') => {
    node.userData.realvirtual ??= {};
    node.userData.realvirtual.ConnectionMode = { StartMode: start };
    const component = new RVConnectionMode(node); component.StartMode = start; component.init();
    registry.register('ConnectionMode', NodeRegistry.computeNodePath(node), component);
    return component;
  };
  const placement = (parent: Object3D, name: string, settings?: Record<string, unknown>) =>
    add(parent, name, { AssetReference: { assetId: 'reused-file' }, ...(settings ? { SceneSettings: settings } : {}) });
  registry.registerNode(NodeRegistry.computeNodePath(root), root);
  const owner = new ModelSettingPlacementOwner(viewer as unknown as RVViewer); owners.push(owner);
  const load = () => { events.emit('model-loaded', {} as never); };
  const edit = (node: Object3D, componentType = 'SceneSettings', fieldName = 'physicsEnabled') => {
    events.emit('component-field-changed', { nodePath: NodeRegistry.computeNodePath(node), componentType, fieldName });
  };
  return { scene, root, registry, events, viewer, host, connectionMode, writer, add, mode, placement, owner, load, edit };
}

describe('only the main model decides (plan-2523 §9.5)', () => {
  it('does not use or persist a placement controller when the main document has none', async () => {
    const f = rig(), placed = f.placement(f.root, 'PlacedController');
    const component = f.mode(f.add(placed, 'Controller'));
    f.load(); await flush();
    expect(resolveMainConnectionMode(f.viewer)).toBeNull();
    expect(ConnectionModeController.find(f.viewer)).toBeNull();
    f.connectionMode.attach(ConnectionModeController.find(f.viewer));
    expect(f.connectionMode.state).toMatchObject({ mode: 'Simulation', startMode: null, source: 'default' });
    ensureSimCommandsRegistered();
    const result = await commandRegistry.execute('sim.setConnectionMode', { mode: 'PLC' },
      { viewer: f.viewer as unknown as RVViewer, origin: 'mcp' });
    expect(result).toMatchObject({ ok: true, value: { mode: 'PLC', persisted: false } });
    expect(component.StartMode).toBe('PLC');
    expect(f.writer).not.toHaveBeenCalled();
    expect(ignored()).toHaveLength(1);
    expect(ignored()[0]).toMatchObject({ nodePath: 'Main/PlacedController', componentType: 'ConnectionMode' });
    expect(ignored()[0].detail).toContain('ConnectionMode.StartMode');
    expect(ignored()[0].detail).toContain('ConnectionMode.Takeover');
  });

  it('uses the main child in document order even if the registry saw the placement first', async () => {
    const f = rig(), placed = f.placement(f.root, 'Placed');
    f.mode(f.add(placed, 'Mode'));
    const child = f.add(f.root, 'OwnController'), component = f.mode(child, 'Simulation');
    f.load(); await flush();
    expect(resolveMainConnectionMode(f.viewer)).toBe(component);
    f.connectionMode.attach(ConnectionModeController.find(f.viewer));
    ensureSimCommandsRegistered();
    expect(await commandRegistry.execute('sim.setConnectionMode', { mode: 'PLC' },
      { viewer: f.viewer as unknown as RVViewer, origin: 'ui' }))
      .toMatchObject({ ok: true, value: { mode: 'PLC', persisted: true, componentPath: 'Main/OwnController' } });
    expect(f.writer).toHaveBeenCalledWith('Main/OwnController', 'PLC', 'Simulation');
    expect(duplicates()).toHaveLength(0);
  });

  it('the rendered group shows the resolved child owner and its editable fields', async () => {
    const f = await modelSettingsFixture({ controller: true });
    f.mount();
    const group = await screen.findByTestId('model-settings-group');
    const controller = group.querySelector('[data-model-settings-entry="controller"]') as HTMLElement;
    expect(resolveMainConnectionMode(f.viewer)?.node).toBe(f.target);
    expect(within(controller).getByText(f.target.name)).toBeTruthy();
    expect(within(controller).queryByText('Not set — viewer defaults apply')).toBeNull();
    expect(controller.querySelector('input, [role="combobox"]')).toBeTruthy();
  });

  it('chooses the first of two main instances in tree order and retires the duplicate warning after removal', async () => {
    const f = rig(), a = f.add(f.root, 'First'), b = f.add(f.root, 'Second');
    f.mode(b); // Deliberately reverse registry insertion order.
    const first = f.mode(a, 'Simulation');
    f.load(); await flush();
    expect(resolveMainConnectionMode(f.viewer)).toBe(first);
    expect(duplicates()).toHaveLength(1);
    expect(duplicates()[0]).toMatchObject({ nodePath: 'Main/First', componentType: 'ConnectionMode' });
    expect(duplicates()[0].detail).toContain('Main/Second');
    f.registry.unregisterSubtree(b); b.removeFromParent();
    f.events.emit('editor-structure-changed', { source: 'asset-editor' }); await flush();
    expect(duplicates()).toHaveLength(0);
  });

  it('reports all differing SceneSettings fields once per placement/component, excluding the step', async () => {
    const f = rig();
    f.root.userData.realvirtual = { SceneSettings: { physicsEnabled: true, gridSizeMm: 500, catalogUrls: ['main'], fixedTimeStepHz: 60 } };
    const p = f.placement(f.root, 'Machine', { physicsEnabled: false, gridSizeMm: 100, catalogUrls: ['placed'], fixedTimeStepHz: 250 });
    f.mode(p);
    f.mode(f.add(p, 'OtherMode')); // Still one warning for this placement's ConnectionMode.
    f.load(); await flush();
    expect(ignored()).toHaveLength(2);
    const settings = ignored().find(problem => problem.componentType === 'SceneSettings')!;
    expect(settings.detail).toContain('SceneSettings.physicsEnabled');
    expect(settings.detail).toContain('SceneSettings.gridSizeMm');
    expect(settings.detail).toContain('SceneSettings.catalogUrls');
    expect(settings.detail).not.toContain('fixedTimeStepHz');
    const step = readModelSimStepHz(f.root);
    reportSimStepProblems(step, findPlacementStepConflicts(f.root, step.hz));
    expect(getProblems().filter(problem => problem.code === SIM_STEP_PLACEMENT_IGNORED_CODE)).toHaveLength(1);
    expect(getProblems().find(problem => problem.code === SIM_STEP_PLACEMENT_IGNORED_CODE)?.detail).toContain('Machine');
  });

  it('equal settings and the step alone create no new warning; unknown future fields participate', async () => {
    const f = rig();
    f.root.userData.realvirtual = { SceneSettings: { catalogUrls: ['same'], future: { a: 1, b: 2 } } };
    const p = f.placement(f.root, 'Machine', { catalogUrls: ['same'], future: { b: 2, a: 1 }, fixedTimeStepHz: 250 });
    f.load(); await flush(); expect(ignored()).toHaveLength(0);
    p.userData.realvirtual.SceneSettings.future.a = 3;
    f.edit(p, 'SceneSettings', 'future'); await flush();
    expect(ignored()).toHaveLength(1);
    expect(ignored()[0].detail).toContain('SceneSettings.future');
  });

  it('waits for scene-ready and includes late and nested placements, without merging two instances of one file', async () => {
    let ready!: () => void;
    const f = rig(new Promise<void>(resolve => { ready = resolve; }));
    const outer = f.placement(f.root, 'Outer', { physicsEnabled: false });
    const own = f.mode(f.add(f.root, 'Own'));
    f.load(); await flush(); expect(ignored()).toHaveLength(0);
    const nested = f.placement(outer, 'Nested'); f.mode(f.add(nested, 'Mode'));
    f.events.emit('layout-content-added', { root: nested });
    ready(); await flush();
    expect(ignored().map(problem => problem.nodePath).sort()).toEqual(['Main/Outer', 'Main/Outer/Nested']);
    expect(resolveMainConnectionMode(f.viewer)).toBe(own);
    const late = f.placement(f.root, 'Late'); f.mode(f.add(late, 'Mode'));
    f.events.emit('layout-content-added', { root: late }); await flush();
    expect(ignored()).toHaveLength(3);
    f.registry.unregisterSubtree(nested); nested.removeFromParent();
    f.events.emit('layout-content-removed', { root: nested, path: 'Main/Outer/Nested' }); await flush();
    expect(ignored().map(problem => problem.nodePath).sort()).toEqual(['Main/Late', 'Main/Outer']);
    f.registry.unregisterSubtree(outer); outer.removeFromParent();
    f.events.emit('layout-content-removed', { root: outer, path: 'Main/Outer' }); await flush();
    expect(ignored()).toHaveLength(1);
  });

  it('replaces findings after edits to placed or main settings and component removal/reload', async () => {
    const f = rig(); f.root.userData.realvirtual = { SceneSettings: { physicsEnabled: true } };
    const p = f.placement(f.root, 'Machine', { physicsEnabled: false }); f.mode(p);
    f.load(); await flush(); expect(ignored()).toHaveLength(2);
    p.userData.realvirtual.ConnectionMode.futureOption = true;
    f.edit(p, 'ConnectionMode', 'futureOption'); await flush();
    expect(ignored().find(problem => problem.componentType === 'ConnectionMode')?.detail).toContain('ConnectionMode.futureOption');
    p.userData.realvirtual.SceneSettings.physicsEnabled = true; f.edit(p); await flush();
    expect(ignored()).toHaveLength(1);
    f.root.userData.realvirtual.SceneSettings.physicsEnabled = false; f.edit(f.root); await flush();
    expect(ignored()).toHaveLength(2);
    delete p.userData.realvirtual.ConnectionMode;
    f.events.emit('component-reloaded', { nodePath: 'Main/Machine' }); await flush();
    expect(ignored()).toHaveLength(1);
    delete p.userData.realvirtual.SceneSettings.physicsEnabled; f.edit(p); await flush();
    expect(ignored()).toHaveLength(0);
  });

  it('an empty placement ConnectionMode still declares ignored default fields', async () => {
    const f = rig(), p = f.placement(f.root, 'Defaults');
    p.userData.realvirtual.ConnectionMode = {};
    f.load(); await flush();
    expect(ignored()).toHaveLength(1);
    expect(ignored()[0].detail).toContain('ConnectionMode.StartMode');
    expect(ignored()[0].detail).toContain('ConnectionMode.Takeover');
    expect(resolveMainConnectionMode(f.viewer)).toBeNull();
  });

  it.each(['clear', 'dispose'] as const)('%s retires both codes and invalidates a pending scene-ready check', async action => {
    const f = rig();
    f.mode(f.add(f.root, 'A')); f.mode(f.add(f.root, 'B')); f.mode(f.placement(f.root, 'Placed'));
    f.load(); await flush(); expect(ignored()).toHaveLength(1); expect(duplicates()).toHaveLength(1);
    let ready!: () => void;
    f.viewer.whenSceneReady.mockReturnValue(new Promise<void>(resolve => { ready = resolve; }));
    f.edit(f.root, 'ConnectionMode', 'StartMode');
    if (action === 'clear') { f.viewer.currentModelRoot = null; f.events.emit('model-cleared'); }
    else f.owner.dispose();
    expect(ignored()).toHaveLength(0); expect(duplicates()).toHaveLength(0);
    ready(); await flush(); expect(ignored()).toHaveLength(0); expect(duplicates()).toHaveLength(0);
    if (action === 'dispose') {
      const calls = f.viewer.whenSceneReady.mock.calls.length;
      f.events.emit('layout-content-added', { root: f.root }); f.load(); f.edit(f.root);
      expect(f.viewer.whenSceneReady).toHaveBeenCalledTimes(calls);
    } else {
      const fresh = new Object3D(); fresh.name = 'Fresh'; f.scene.add(fresh); f.viewer.currentModelRoot = fresh;
      f.mode(f.placement(fresh, 'NewPlacement')); f.load(); await flush();
      expect(ignored()).toHaveLength(1); expect(duplicates()).toHaveLength(0);
    }
  });

  it('keeps unrelated and other-owner entries on teardown and declares both lifecycles', async () => {
    const a = rig(), b = rig();
    a.mode(a.placement(a.root, 'SameName')); b.mode(b.placement(b.root, 'SameName'));
    a.load(); b.load(); await flush(); expect(ignored()).toHaveLength(2);
    reportProblem({ id: 'unrelated', code: 'test-unrelated', severity: 'info', title: 'Unrelated', detail: 'Unrelated entry must survive owner teardown' });
    a.owner.dispose(); expect(ignored()).toHaveLength(1);
    expect(getProblems().some(problem => problem.id === 'unrelated')).toBe(true);
    for (const code of [CONNECTION_MODE_DUPLICATE, MODEL_SETTING_PLACEMENT_IGNORED]) {
      expect(PROBLEM_CODE_CLASSIFICATION[code]?.retire).toBe('owner-teardown');
    }
  });

  it('embedded references are owned content and scene siblings are outside the main document', async () => {
    const f = rig(), embedded = f.add(f.root, 'Embedded', { AssetReference: { assetId: 'inline', embedded: true } });
    const external = f.add(f.scene, 'Outside'); f.mode(external);
    const component = f.mode(f.add(embedded, 'Mode'));
    f.load(); await flush();
    expect(resolveMainConnectionMode(f.viewer)).toBe(component);
    expect(ignored()).toHaveLength(0); expect(duplicates()).toHaveLength(0);
  });

  it('shows ignored SceneSettings and ConnectionMode sections read-only on a placement root', async () => {
    const f = await modelSettingsFixture();
    f.target.userData.realvirtual = { AssetReference: { assetId: 'placed' },
      SceneSettings: { physicsEnabled: false, gridSizeMm: 100, fixedTimeStepHz: 250 },
      ConnectionMode: { StartMode: 'PLC', Takeover: 'Signal' } };
    const view = f.mount(f.viewer.registry!.getPathForNode(f.target)!);
    expect(await screen.findAllByText('Ignored: only the main model decides')).toHaveLength(2);
    expect(view.container.querySelector('input, textarea, select, [role="combobox"]')).toBeNull();
    expect(screen.queryByTestId('model-settings-group')).toBeNull();
    expect(f.write).not.toHaveBeenCalled();
  });
});
