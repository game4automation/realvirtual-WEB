// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2695 P2 / D8-D9: real bodies, plugin host and component prescan. */
import { afterEach, describe, expect, it } from 'vitest';
import { Group, type Object3D } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { registerDesFeature } from '../src/features/des.register';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { makeAddNodeOp } from '../src/core/hmi/scene/rv-scene-node-ops';
import { makeDraftScene } from '../src/core/hmi/scene/rv-scene-types';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';

let handle: TestViewerHandle | undefined;
let store: SceneStore | undefined;
let asset: AssetDocument | undefined;
afterEach(() => {
  setActiveEditTarget(null);
  asset?.dispose(); asset = undefined;
  store?.dispose(); store = undefined;
  handle?.dispose(); handle = undefined;
});
async function viewer() {
  handle = await createTestViewer('webgl', { desRunner: false });
  return handle.viewer;
}
/** plan-2695 (A): authored components start their feature without waiting. */
async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const t0 = performance.now();
  while (!cond()) {
    if (performance.now() - t0 > ms) throw new Error(`timeout: ${what}`);
    await new Promise(r => setTimeout(r, 20));
  }
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}
async function model(type?: string) {
  const root = new Group();
  root.name = 'FeatureFixture';
  const node = new Group();
  node.name = 'Component';
  if (type) node.userData.realvirtual = { [type]: {} };
  root.add(node);
  return objectToGlb(root);
}
const COMPONENTS = [
  ['ik-path-visualizer', 'RobotIK'],
  ['ik-path-visualizer', 'IKPath'],
  ['ik-path-visualizer', 'IKTarget'],
  ['agv-scanner-fields', 'Agv'],
] as const;

describe('core plugins activate only on demand', () => {
  it.each(['import', 'dependency'])('viewer disposal during the DES %s installs no workspace or slots', async phase => {
    const v = await viewer();
    const started = deferred(), held = deferred();
    if (phase === 'import') {
      v.features.define({ id: 'des-workspace', label: 'Held workspace', origin: 'core', activation: ['mode:des'],
        load: async () => { started.resolve(); await held.promise; return import('../src/features/des-workspace.body'); } });
    }
    v.features.define({ id: 'des', label: 'Held DES', origin: 'core', activation: [],
      load: async () => ({ activate: async () => {
        if (phase === 'dependency') { started.resolve(); await held.promise; }
      } }) });
    const pending = v.features.ensure('des-workspace', 'mode:des');
    await started.promise;
    handle!.dispose();
    held.resolve();
    await pending;
    expect(v.getPlugin('des-workspace')).toBeUndefined();
    for (const slot of ['overlay', 'toolbar-button-leading'] as const) {
      expect(v.uiRegistry.getSlotComponents(slot).filter(entry => entry.pluginId === 'des-workspace')).toEqual([]);
    }
    expect(v.features.isActive('des-workspace')).toBe(false);
  }, 60_000);

  it('rigging an unrigged model through the robot tool installs the IK visualizer', async () => {
    const v = await viewer();
    const tree = addressedRobotTree();
    const robot = tree.children[0];
    delete robot.userData.realvirtual.RobotIK;
    robot.remove(robot.getObjectByName('ExistingPath')!);
    await v.loadModel('unrigged.glb', { data: await objectToGlb(tree), preserveHierarchy: true });
    expect(v.getPlugin('ik-path-visualizer')).toBeUndefined();
    expect(v.registry!.getAll('RobotIK')).toHaveLength(0);
    const node = v.currentModelRoot!.getObjectByName('Robot')!;
    const result = JSON.parse(await new McpRobotTools(() => v).rigRobot(v.registry!.getPathForNode(node)!));
    expect(result).toMatchObject({ ok: true });
    await until(() => v.getPlugin('ik-path-visualizer') !== undefined, 'plugin ' + 'ik-path-visualizer');
    expect(v.getPlugin('ik-path-visualizer')?.id).toBe('ik-path-visualizer');
  }, 60_000);

  it.each(['path', 'target'])('robot %s authoring activates a pending IK visualizer', async kind => {
    const v = await viewer();
    v.setPluginUserEnabled('ik-path-visualizer', false);
    await v.loadModel('robot.glb', { data: await objectToGlb(addressedRobotTree()), preserveHierarchy: true });
    expect(v.getPlugin('ik-path-visualizer')).toBeUndefined();
    v.setPluginUserEnabled('ik-path-visualizer', true);
    const tools = new McpRobotTools(() => v);
    const robot = v.registry!.getAll('RobotIK')[0];
    const path = v.registry!.getAll('IKPath')[0];
    const result = JSON.parse(kind === 'path' ? await tools.createPath(robot.path, 'AuthoredPath')
      : await tools.addTarget(path.path, undefined, undefined, undefined, 'AuthoredTarget', undefined, true));
    expect(result.error).toBeUndefined();
    expect(v.registry!.getAll<{ node: Object3D }>(kind === 'path' ? 'IKPath' : 'IKTarget')
      .some(entry => entry.instance.node.name === (kind === 'path' ? 'AuthoredPath' : 'AuthoredTarget'))).toBe(true);
    await until(() => v.getPlugin('ik-path-visualizer') !== undefined, 'plugin ' + 'ik-path-visualizer');
    expect(v.getPlugin('ik-path-visualizer')?.id).toBe('ik-path-visualizer');
  }, 60_000);

  it.each(COMPONENTS.flatMap(([id, type]) => (['scene', 'asset'] as const).map(route => [id, type, route] as const)))('%s activates after constructing %s through %s authoring', async (id, type, route) => {
    const v = await viewer();
    await v.loadModel('empty.glb', { data: await model(), preserveHierarchy: true });
    expect(v.getPlugin(id)).toBeUndefined();
    const parentPath = v.registry!.getPathForNode(v.currentModelRoot!)!;
    if (route === 'scene') {
      store = new SceneStore(v);
      await store.applyOp(makeAddNodeOp(v.registry, { parentPath, name: 'Authored', position: [0, 0, 0],
        quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: { [type]: {} } }));
    } else {
      asset = scratchAssetDocument(v, 'Component authoring');
      const nodePath = v.registry!.getPathForNode(v.currentModelRoot!.getObjectByName('Component')!)!;
      asset.addComponent(nodePath, type, {});
      await asset.whenIdle();
    }
    await until(() => v.getPlugin(id) !== undefined, 'plugin ' + id);
    expect(v.getPlugin(id)?.id).toBe(id);
    const node = v.currentModelRoot!.getObjectByName(route === 'scene' ? 'Authored' : 'Component')!;
    expect(node.userData.realvirtual[type]).toEqual({});
    // Agv is a material-flow payload; its live behavior is bound separately.
    if (type !== 'Agv') expect(v.registry!.getAll(type)).toHaveLength(1);
  }, 60_000);

  it.each(COMPONENTS)('%s activates after cloning a subtree carrying %s', async (id, type) => {
    const v = await viewer();
    v.setPluginUserEnabled(id, false);
    await v.loadModel('component.glb', { data: await model(type), preserveHierarchy: true });
    expect(v.getPlugin(id)).toBeUndefined();
    v.setPluginUserEnabled(id, true);
    asset = scratchAssetDocument(v, 'Component clone');
    const nodePath = v.registry!.getPathForNode(v.currentModelRoot!.getObjectByName('Component')!)!;
    const copyPath = await asset.cloneNode(nodePath, { name: 'Copied' });
    await until(() => v.getPlugin(id) !== undefined, 'plugin ' + id);
    expect(v.getPlugin(id)?.id).toBe(id);
    expect(v.registry!.getNode(copyPath)!.userData.realvirtual[type]).toEqual({});
    if (type !== 'Agv') expect(v.registry!.getAll(type)).toHaveLength(2);
  }, 60_000);

  it.each(COMPONENTS)('%s activates when scene replay introduces %s', async (id, type) => {
    const v = await viewer();
    await v.loadScene(makeDraftScene({ kind: 'empty' }, 'Replay fixture'));
    expect(v.getPlugin(id)).toBeUndefined();
    const parentPath = v.registry!.getPathForNode(v.currentModelRoot!)!;
    const replay = makeDraftScene({ kind: 'empty' }, 'Replay fixture');
    replay.edits.ops = [makeAddNodeOp(v.registry, { parentPath, name: 'Replayed', position: [0, 0, 0],
      quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: { [type]: {} } })];
    await v.loadScene(replay);
    await until(() => v.getPlugin(id) !== undefined, 'plugin ' + id);
    expect(v.getPlugin(id)?.id).toBe(id);
    expect(v.currentModelRoot!.getObjectByName('Replayed')!.userData.realvirtual[type]).toEqual({});
    if (type !== 'Agv') expect(v.registry!.getAll(type)).toHaveLength(1);
  }, 60_000);

  it('startup exposes DES and PLC commands before DES activation', async () => {
    // main.ts imports this boot module eagerly, before creating the viewer.
    // Discovery must work before any explicit registration or MCP bootstrap.
    await import('../src/boot/boot-load-model');
    const v = await viewer();
    registerDesFeature(v);
    expect(v.features.isActive('des')).toBe(false);
    expect(v.features.isActive('des-workspace')).toBe(false);
    expect(v.getPlugin('des-workspace')).toBeUndefined();
    for (const id of [
      'des.setMode', 'des.stats', 'des.components', 'des.bottleneck', 'des.step',
      'plc.deploy', 'plc.run', 'plc.status', 'plc.stop',
      'des.fastForward', 'des.run', 'des.setEnd', 'des.stats.window', 'des.badges',
      'des.seed.get', 'des.seed.set',
    ]) {
      expect(commandRegistry.get(id), id).toBeDefined();
    }

    // The lazy workspace and MCP bootstrap may register these again later.
    const descriptors = commandRegistry.list();
    const { ensureDesRunCommandsRegistered } = await import('../src/core/hmi/des-run-commands');
    const { ensureDesPlcCommandsRegistered } = await import('../src/core/hmi/des-plc-commands');
    ensureDesRunCommandsRegistered();
    ensureDesPlcCommandsRegistered();
    expect(commandRegistry.list()).toEqual(descriptors);
    expect(v.features.isActive('des')).toBe(false);
    expect(v.getPlugin('des-workspace')).toBeUndefined();
  }, 60_000);

  it.each(COMPONENTS)('%s installs when the model carries %s', async (id, type) => {
    const v = await viewer();
    expect(v.features.isDeclared(id)).toBe(true);
    expect(v.getPlugin(id)).toBeUndefined();
    await v.loadModel('empty.glb', { data: await model() });
    expect(v.getPlugin(id)).toBeUndefined();
    // Numbered rv_extras keys must match the canonical prescan trigger too.
    await v.loadModel('component.glb', { data: await model(`${type}_1`) });
    const plugin = v.getPlugin(id);
    expect(plugin?.id).toBe(id);
    await v.features.ensureForComponentTypes([type]);
    expect(v.getPlugin(id)).toBe(plugin);
  }, 60_000);

  it.each(COMPONENTS)('user off prevents %s on a model with %s; on retries', async (id, type) => {
    const v = await viewer();
    v.setPluginUserEnabled(id, false);
    await v.loadModel('disabled.glb', { data: await model(type) });
    expect(v.getPlugin(id)).toBeUndefined();
    expect(v.features.isActive(id)).toBe(false);
    v.setPluginUserEnabled(id, true);
    await v.features.ensureForComponentTypes([type]);
    await until(() => v.getPlugin(id) !== undefined, 'plugin ' + id);
    expect(v.getPlugin(id)?.id).toBe(id);
  }, 60_000);

  it.each(['planner', 'des'])('snap-flip installs on mode:%s', async mode => {
    const v = await viewer();
    registerDesFeature(v);
    expect(v.getPlugin('snap-flip-icon')).toBeUndefined();
    await v.features.ensureForMode(mode);
    await until(() => v.getPlugin('snap-flip-icon') !== undefined, 'plugin ' + 'snap-flip-icon');
    expect(v.getPlugin('snap-flip-icon')?.id).toBe('snap-flip-icon');
  }, 60_000);

  it.each(['planner', 'des'])('snap-flip off stays uninstalled on mode:%s', async mode => {
    const v = await viewer();
    registerDesFeature(v);
    v.setPluginUserEnabled('snap-flip-icon', false);
    await v.features.ensureForMode(mode);
    expect(v.getPlugin('snap-flip-icon')).toBeUndefined();
    expect(v.features.isActive('snap-flip-icon')).toBe(false);
  }, 60_000);

  it('DES component activation does not install its workspace; mode activation keeps the same id', async () => {
    const v = await viewer();
    registerDesFeature(v);
    const before = v.features.statuses().find(row => row.id === 'des-workspace');
    expect(before).toMatchObject({ state: 'declared', plugin: { id: 'des-workspace', userToggle: true } });
    await v.loadModel('des.glb', { data: await model('DESManager') });
    expect(v.features.isActive('des')).toBe(true);
    expect(v.getPlugin('des-workspace')).toBeUndefined();
    v.setPluginUserEnabled('des-workspace', false);
    await v.features.ensureForMode('des');
    expect(v.getPlugin('des-workspace')).toBeUndefined();
    v.setPluginUserEnabled('des-workspace', true);
    await v.features.ensureForMode('des');
    expect(v.getPlugin('des-workspace')?.id).toBe(before?.id);
    expect(v.features.statuses().filter(row => row.id === before?.id)).toHaveLength(1);
  }, 60_000);

  it.each([false, true])('mode:des registers the clock opener and releases it on exit (already active: %s)', async alreadyActive => {
    const v = await viewer();
    v.modes.register({ id: 'hmi', label: 'HMI' }).register({ id: 'des', label: 'DES' });
    registerDesFeature(v);
    expect(await v.modes.setModeAsync('hmi')).toBe(true);
    expect(v.getPlugin('des-workspace')).toBeUndefined();
    expect(panelOpeners.has('des-clock-settings')).toBe(false);

    // Hold off the workspace to exercise use() after DES is already active,
    // as well as the usual enter-guard path that loads before the mode commits.
    if (alreadyActive) v.setPluginUserEnabled('des-workspace', false);
    expect(await v.modes.setModeAsync('des')).toBe(true);
    if (alreadyActive) {
      expect(v.modes.activeMode).toBe('des');
      expect(v.getPlugin('des-workspace')).toBeUndefined();
      expect(panelOpeners.has('des-clock-settings')).toBe(false);
      v.setPluginUserEnabled('des-workspace', true);
      await v.features.ensureForMode('des');
    }
    expect(v.features.isActive('des-workspace')).toBe(true);
    await until(() => v.getPlugin('des-workspace') !== undefined, 'plugin ' + 'des-workspace');
    expect(v.getPlugin('des-workspace')?.id).toBe('des-workspace');
    expect(panelOpeners.get('des-clock-settings')).toMatchObject({ kind: 'tool', title: 'Simulation clock' });

    expect(await v.modes.setModeAsync('hmi')).toBe(true);
    expect(panelOpeners.has('des-clock-settings')).toBe(false);
  }, 60_000);

  it('user off during the DES dependency installs no workspace or slots; on plus a new trigger retries', async () => {
    const v = await viewer();
    expect(v.features.isDeclared('des-workspace')).toBe(true);
    const started = deferred(), dependency = deferred();
    v.features.define({ id: 'des', label: 'Held DES', origin: 'core', activation: [],
      load: async () => ({ activate: async () => { started.resolve(); await dependency.promise; } }) });
    const pending = v.features.ensure('des-workspace', 'mode:des');
    await started.promise;
    v.setPluginUserEnabled('des-workspace', false);
    dependency.resolve();
    await pending;
    expect(v.getPlugin('des-workspace')).toBeUndefined();
    for (const slot of ['overlay', 'toolbar-button-leading'] as const) {
      expect(v.uiRegistry.getSlotComponents(slot).filter(entry => entry.pluginId === 'des-workspace')).toEqual([]);
    }
    expect(v.features.isActive('des-workspace')).toBe(false);
    v.setPluginUserEnabled('des-workspace', true);
    await v.features.ensure('des-workspace', 'mode:des');
    await until(() => v.getPlugin('des-workspace') !== undefined, 'plugin ' + 'des-workspace');
    expect(v.getPlugin('des-workspace')?.id).toBe('des-workspace');
    expect(v.uiRegistry.getSlotComponents('overlay').some(entry => entry.pluginId === 'des-workspace')).toBe(true);
  }, 60_000);

  it.each(['withdraw', 'replace'])('a workspace declaration that expires during DES activation cannot install (%s)', async action => {
    const v = await viewer();
    expect(v.features.isDeclared('des-workspace')).toBe(true);
    const { defineDesWorkspaceFeature } = await import('../src/features/des-workspace.register');
    const owner = { id: 'workspace-feature-owner', init: () => defineDesWorkspaceFeature(v.features) };
    v.use(owner);
    const started = deferred(), dependency = deferred();
    v.features.define({ id: 'des', label: 'Held DES', origin: 'core', activation: [],
      load: async () => ({ activate: async () => { started.resolve(); await dependency.promise; } }) });
    const pending = v.features.ensure('des-workspace', 'mode:des');
    await started.promise;
    if (action === 'withdraw') v.removePlugin(owner.id);
    else defineDesWorkspaceFeature(v.features);
    dependency.resolve();
    await pending;
    expect(v.getPlugin('des-workspace')).toBeUndefined();
    expect(v.features.isActive('des-workspace')).toBe(false);
    expect(v.uiRegistry.getSlotComponents('overlay').filter(entry => entry.pluginId === 'des-workspace')).toEqual([]);
    if (action === 'withdraw') v.use(owner);
    await v.features.ensure('des-workspace', 'mode:des');
    await until(() => v.getPlugin('des-workspace') !== undefined, 'plugin ' + 'des-workspace');
    expect(v.getPlugin('des-workspace')?.id).toBe('des-workspace');
  }, 60_000);
});

describe('plan-2695 (A): construction stays synchronous, the feature follows', () => {
  it('a visualizer whose import is held shows the path authored meanwhile once it installs', async () => {
    const v = await viewer();
    // Hold the real body: the rig starts the activation, path and target are built while it waits.
    const started = deferred(), held = deferred();
    v.features.define({ id: 'ik-path-visualizer', label: 'IK path visualizer (held)', origin: 'core',
      plugin: { id: 'ik-path-visualizer', userToggle: true },
      activation: ['component:RobotIK', 'component:IKPath', 'component:IKTarget'],
      load: async () => { started.resolve(); await held.promise; return import('../src/features/ik-path-visualizer.body'); } });
    const tree = addressedRobotTree();
    const robot = tree.children[0];
    delete robot.userData.realvirtual.RobotIK;
    robot.remove(robot.getObjectByName('ExistingPath')!);
    await v.loadModel('unrigged.glb', { data: await objectToGlb(tree), preserveHierarchy: true });
    expect(v.getPlugin('ik-path-visualizer')).toBeUndefined();
    const node = v.currentModelRoot!.getObjectByName('Robot')!;
    const robotPath = v.registry!.getPathForNode(node)!;
    const tools = new McpRobotTools(() => v);
    expect(JSON.parse(await tools.rigRobot(robotPath))).toMatchObject({ ok: true });
    await started.promise;
    expect(JSON.parse(await tools.createPath(robotPath, 'AuthoredPath')).error).toBeUndefined();
    // The visualizer draws a path once it has a target (an empty path has no line).
    const authored = v.registry!.getAll<{ node: Object3D }>('IKPath').find(entry => entry.instance.node.name === 'AuthoredPath')!;
    expect(JSON.parse(await tools.addTarget(authored.path, undefined, undefined, undefined, 'AuthoredTarget', undefined, true)).error).toBeUndefined();
    expect(v.getPlugin('ik-path-visualizer')).toBeUndefined();
    held.resolve();
    await until(() => v.getPlugin('ik-path-visualizer') !== undefined, 'visualizer installed');
    const shown = () => [...((v.getPlugin('ik-path-visualizer') as unknown as { shown: Map<{ node: Object3D }, unknown> }).shown.keys())];
    await until(() => shown().some(p => p.node.name === 'AuthoredPath'), 'visualizer shows the authored path');
  }, 60_000);

  it.each(['scene', 'asset'] as const)('a failing feature load leaves the %s op recorded normally; only the status row fails', async route => {
    const v = await viewer();
    await v.loadModel('empty.glb', { data: await model(), preserveHierarchy: true });
    v.features.define({ id: 'prep-probe', label: 'Preparation probe', origin: 'core',
      activation: ['component:PrepProbe'], load: (() => Promise.reject(new Error('chunk failed'))) as never });
    const failed = () => until(() => v.features.statuses().find(row => row.id === 'prep-probe')?.state === 'failed', 'failed status row');
    if (route === 'scene') {
      store = new SceneStore(v);
      const parentPath = v.registry!.getPathForNode(v.currentModelRoot!)!;
      await store.applyOp(makeAddNodeOp(v.registry, { parentPath, name: 'Probed', position: [0, 0, 0],
        quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: { PrepProbe: {} } }));
      await failed();
      expect(store.canUndo()).toBe(true);
      expect(v.currentModelRoot!.getObjectByName('Probed')!.userData.realvirtual.PrepProbe).toEqual({});
      await store.undo();
      expect(v.currentModelRoot!.getObjectByName('Probed')).toBeUndefined();
      expect(store.canRedo()).toBe(true);
      await store.redo();
      expect(v.currentModelRoot!.getObjectByName('Probed')!.userData.realvirtual.PrepProbe).toEqual({});
    } else {
      asset = scratchAssetDocument(v, 'Probe component');
      const nodePath = v.registry!.getPathForNode(v.currentModelRoot!.getObjectByName('Component')!)!;
      const before = asset.getSnapshot().opCount;
      await asset.applyOp({ ...assetOpHeader(), kind: 'addComponent', nodePath, componentType: 'PrepProbe', fields: {} });
      await failed();
      const component = () => v.currentModelRoot!.getObjectByName('Component')!.userData.realvirtual?.PrepProbe;
      expect(asset.getSnapshot().opCount).toBe(before + 1);
      expect(component()).toEqual({});
      await asset.undo();
      expect(component()).toBeUndefined();
      await asset.redo();
      expect(component()).toEqual({});
      expect(asset.getSnapshot().opCount).toBe(before + 1);
    }
  }, 60_000);
});
