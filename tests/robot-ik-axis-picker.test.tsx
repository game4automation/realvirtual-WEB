// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Phase A / RR1: the real planner row writes reference arrays through its existing op log. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Group, Object3D } from 'three';
import '../src/core/engine/rv-web-start-layout';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { ReferencePickerRow } from '../src/core/hmi/ReferencePickerRow';
import { armNodeLinkDrag, cancelNodeLinkDrag, endNodeLinkDrag, updateNodeLinkDrag } from '../src/core/hmi/node-link-drag-store';
import { PropertyInspector } from '../src/core/hmi/rv-property-inspector';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { isFieldOverridden, sceneOverlayOverriddenFields } from '../src/core/hmi/rv-field-override';
import { loadRuleAdapters } from '../src/core/hmi/rv-inspector-adapters';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { getProjectStore } from '../src/core/project/project-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { McpCommandTools, setCommandStepHooks, setGatewayCommandClassesState } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RVDrive } from '../src/core/engine/rv-drive';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { getActiveEditTarget, bindEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { RV_SYNTHETIC_KEY } from '../src/core/engine/rv-bake-chunk';
import { getAssetOverrides } from '../src/core/engine/rv-asset-reference';
import { fieldReferenceContext } from '../src/core/engine/rv-reference-context';
import { getNodeId, setNodeId } from '../src/core/engine/rv-node-id';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { installFakeDocumentProject, type FakeDocumentProject } from './helpers/fake-document-project';
import { bootRealLoaderViewer, dataUrlOf, jsonNodes, referenceNode, type Booted } from './helpers/nested-placement-fixture';

// Save routing is exercised with real GLB bytes; thumbnail sidecars are a
// separate save product and use the same seam as the other save-routing tests.
vi.mock('../src/core/thumbnails/rv-thumbnail-write', async () =>
  (await import('./helpers/mock-thumbnail-write')).mockThumbnailWriteModule());

const DOC_ID = 'doc-axis-picker', DOC_PATH = 'fixtures/axis-picker.glb';
const ROBOT_ID = 'nid-addressed-robot';
const ref = (address: string) => ({ type: 'ComponentReference', componentType: 'Drive', address });
let booted: Booted | undefined, store: SceneStore | undefined, project: FakeDocumentProject | undefined;
let previousStore: SceneStore | null;
const disposers: Array<() => void> = [];

beforeEach(async () => {
  localStorage.clear(); previousStore = getSceneStore(); setActiveEditTarget(null); setActiveAssetContext(null);
  await Promise.all([loadFieldGroups(), loadRuleAdapters()]);
});
afterEach(() => {
  cancelNodeLinkDrag(); cleanup(); setActiveAssetContext(null); setActiveEditTarget(null);
  disposers.splice(0).reverse().forEach(dispose => dispose()); store?.dispose(); store = undefined;
  setSceneStore(previousStore!); project?.restore(); project = undefined;
  booted?.h.dispose(); booted = undefined; vi.restoreAllMocks();
});

async function fixture(kind: 'project' | 'placed' | 'nested', empty = true,
  fieldSpec?: { componentType: string; field: string; value: unknown; nodeName?: string }) {
  const robot = addressedRobotTree();
  if (empty) robot.getObjectByName('Robot')!.userData.realvirtual.RobotIK.Axis = [];
  const componentType = fieldSpec?.componentType ?? 'RobotIK', fieldName = fieldSpec?.field ?? 'Axis';
  const authoredOwner = robot.getObjectByName(fieldSpec?.nodeName ?? 'Robot')!;
  const ownerId = getNodeId(authoredOwner)!;
  if (fieldSpec) {
    const rv = authoredOwner.userData.realvirtual;
    rv[componentType] = { ...rv[componentType], [fieldName]: fieldSpec.value };
  }
  let bytes: ArrayBuffer;
  const occurrence = kind === 'nested' ? 'outer/inner' : kind === 'placed' ? 'outer' : '';
  if (kind === 'project') bytes = await exportAssetGlb(robot, robot.name);
  else {
    let url = dataUrlOf(await exportAssetGlb(robot, robot.name));
    if (kind === 'nested') {
      const assembly = new Group(); assembly.name = 'Assembly';
      // Keep a genuine assembly root: a lone empty reference child is peeled
      // off by unwrapGltfRoot, leaving no child for the nested-reference scan.
      const datum = new Object3D(); datum.name = 'AssemblyDatum'; setNodeId(datum, 'assembly-datum');
      assembly.add(datum);
      assembly.add(referenceNode('Inner', 'inner', url, true, [0, 0, 0], 'synthetic-robot'));
      url = dataUrlOf(await objectToGlb(assembly));
    }
    const root = new Group(); root.name = 'Cell';
    root.add(referenceNode('Outer', 'outer', url, true, [0, 0, 0], 'synthetic-assembly'));
    // The same id in the outer document catches accidental inner-document addresses.
    const decoy = new Object3D(); decoy.name = 'Decoy'; setNodeId(decoy, 'nid-addressed-axis-1');
    decoy.userData.realvirtual.Drive = { Direction: 'RotationY' }; root.add(decoy);
    bytes = await objectToGlb(root);
  }
  booted = await bootRealLoaderViewer();
  const viewer = booted.h.viewer;
  project = installFakeDocumentProject({ documents: [{ id: DOC_ID, path: DOC_PATH, name: 'Axis picker' }],
    files: { [DOC_PATH]: new Uint8Array(bytes) } });
  store = new SceneStore(viewer); setSceneStore(store);
  await store.openDocument(DOC_ID, { updateUrl: false }); await viewer.whenSceneReady();
  const registry = viewer.registry!, owner = registry.getNodeByAddress(ownerId, occurrence)!;
  expect(owner).not.toBeNull();
  const plugin = new RvExtrasEditorPlugin();
  (plugin as unknown as { _viewer: unknown })._viewer = viewer;
  const getPlugin = viewer.getPlugin.bind(viewer);
  vi.spyOn(viewer, 'getPlugin').mockImplementation(id => id === 'rv-extras-editor' ? plugin : getPlugin(id));
  const execute = commandRegistry.execute.bind(commandRegistry);
  const dispatches: ReturnType<typeof commandRegistry.execute>[] = [];
  const dispatch = vi.spyOn(commandRegistry, 'execute').mockImplementation((...args) => {
    const result = execute(...args); dispatches.push(result); return result;
  });
  let settledCommands = 0;
  const writes: Promise<void>[] = [];
  const edit = vi.fn((field: string, value: unknown, awaitCompletion?: boolean) => {
    let done: Promise<void> | undefined;
    const ok = plugin.updateOverlayField(registry.getPathForNode(owner)!, componentType, field, value,
      awaitCompletion ? write => { writes.push(write); done = write; } : undefined,
      bindEditTarget(getActiveEditTarget()));
    return ok ? { ok: true, done } : { ok: false, reason: plugin.lastRefusal ?? 'Edit refused' };
  });
  const view = () => {
    return <ComponentSection nodePath={registry.getPathForNode(owner)!} node={owner} componentType={componentType}
    data={owner.userData.realvirtual[componentType]} overriddenFields={new Set()} consumedOnly={false}
    viewer={viewer} signalStore={null} fields={[fieldName]} isFieldVisible={field => field === fieldName} hideActions
    onFieldEdit={edit} onFieldReset={() => {}} onResetComponent={() => {}} />;
  };
  return { viewer, registry, owner, plugin, writes, edit, view, occurrence, store, dispatch,
    axis: () => owner.userData.realvirtual.RobotIK.Axis,
    async settle() {
      await waitFor(() => expect(dispatches.length).toBeGreaterThan(settledCommands));
      const count = dispatches.length;
      await act(async () => { await Promise.all(dispatches); await Promise.all(writes); });
      settledCommands = count;
    },
  };
}

/** Mount the production inspector and its command-backed reference callback. */
function mountInspector(f: Awaited<ReturnType<typeof fixture>>, mode: 'planner' | 'editor' = 'planner') {
  vi.spyOn(f.viewer.modes, 'activeMode', 'get').mockReturnValue(mode);
  // Reopen uses a fresh plugin. Both the hook and commands must resolve that instance.
  if (vi.isMockFunction(f.viewer.getPlugin)) vi.mocked(f.viewer.getPlugin).mockRestore();
  const getPlugin = f.viewer.getPlugin.bind(f.viewer);
  vi.spyOn(f.viewer, 'getPlugin').mockImplementation(id => id === 'rv-extras-editor' ? f.plugin : getPlugin(id));
  // The loaded fixture is already scene-ready. This lifecycle hook installs
  // the production overlay subscription; its LoadResult argument is unused.
  f.plugin.onModelLoaded({} as Parameters<RvExtrasEditorPlugin['onModelLoaded']>[0], f.viewer);
  disposers.push(() => f.plugin.dispose());
  const path = f.registry.getPathForNode(f.owner)!;
  for (const type of Object.keys(f.owner.userData.realvirtual)) {
    persistCollapsed('rv-inspector-section-collapsed', `${path}:${type}`, false);
  }
  f.plugin.selectNode(path, true);
  return render(<RVViewerProvider value={f.viewer}><PropertyInspector viewer={f.viewer} /></RVViewerProvider>);
}

async function addAxis(name: string) {
  fireEvent.click(await screen.findByRole('button', { name: 'Axis: add Drive' }));
  await screen.findByRole('listbox');
  fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: new RegExp(`^(?:Use )?${name}$`) }));
}

async function editTargetSpeed(f: Awaited<ReturnType<typeof fixture>>, value: number) {
  const input = await screen.findByRole('textbox', { name: 'TargetSpeed' });
  fireEvent.change(input, { target: { value: String(value) } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await act(async () => { await f.store.document.whenIdle(); });
}

describe('RobotIK.Axis picker in the planner', () => {
  it.each(['placed', 'nested'] as const)('%s: a planner numeric field keeps its live override, badge, history and saved value', async kind => {
    const f = await fixture(kind, true, { componentType: 'Drive', field: 'TargetSpeed', value: 100, nodeName: 'A1' });
    mountInspector(f);
    const path = f.registry.getPathForNode(f.owner)!;
    const outer = f.registry.getNodeByAddress('outer')!;
    const key = `${kind === 'nested' ? 'inner' : ''}#nid-addressed-axis-1`;
    const stored = () => getAssetOverrides(outer)?.byAddress[key]?.Drive?.TargetSpeed;
    const live = () => (f.registry.getByPath('Drive', path) as RVDrive).TargetSpeed;
    expect(isFieldOverridden(f.viewer, path, 'Drive', 'TargetSpeed')).toBe(false);
    await editTargetSpeed(f, 250);
    expect(f.owner.userData.realvirtual.Drive.TargetSpeed).toBe(250); expect(live()).toBe(250);
    expect(stored()).toBe(250); expect(f.store.document.ops).toHaveLength(1);
    expect(isFieldOverridden(f.viewer, path, 'Drive', 'TargetSpeed')).toBe(true);
    expect(await screen.findByRole('button', { name: 'reset TargetSpeed to default' })).toBeDefined();
    expect(sceneOverlayOverriddenFields(f.viewer, path, 'Drive')).toContain('TargetSpeed');
    expect(screen.getAllByText('1 override')).toHaveLength(2);
    expect(within(screen.getByRole('button', { name: 'Reset 1 override for Drive' }))
      .getByText('1 override')).toBeDefined();
    expect(within(screen.getByRole('button', { name: 'Reset All' }).closest('div')!)
      .getByText('1 override')).toBeDefined();
    await act(async () => { await f.store.undo(); });
    expect(f.owner.userData.realvirtual.Drive.TargetSpeed).toBe(100); expect(live()).toBe(100);
    expect(getAssetOverrides(outer)).toBeNull();
    expect(isFieldOverridden(f.viewer, path, 'Drive', 'TargetSpeed')).toBe(false);
    expect(screen.queryByRole('button', { name: 'reset TargetSpeed to default' })).toBeNull();
    await act(async () => { await f.store.redo(); });
    expect(f.owner.userData.realvirtual.Drive.TargetSpeed).toBe(250); expect(live()).toBe(250);
    expect(stored()).toBe(250);
    expect(await screen.findByRole('button', { name: 'reset TargetSpeed to default' })).toBeDefined();
    if (kind === 'nested') expect(getAssetOverrides(f.registry.getNodeByAddress('inner', 'outer')!)).toBeNull();
    cleanup(); expect(await f.store.save()).toBe('saved');
    const serializedOuter = jsonNodes(project!.files.get(DOC_PATH)!)
      .find(n => (n.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === 'outer')!;
    expect(serializedOuter.extras).toMatchObject({ realvirtual: { AssetOverrides: { byAddress: { [key]: { Drive: { TargetSpeed: 250 } } } } } });
    expect(serializedOuter.children ?? []).toEqual([]);
    await f.store.openDocument(DOC_ID, { updateUrl: false }); await f.viewer.whenSceneReady();
    const registry = f.viewer.registry!, reloaded = registry.getNodeByAddress('nid-addressed-axis-1', f.occurrence)!;
    const reloadedPath = registry.getPathForNode(reloaded)!;
    expect(reloaded.userData.realvirtual.Drive.TargetSpeed).toBe(250);
    expect((registry.getByPath('Drive', reloadedPath) as RVDrive).TargetSpeed).toBe(250);
    expect(getAssetOverrides(registry.getNodeByAddress('outer')!)?.byAddress[key]?.Drive?.TargetSpeed).toBe(250);
    expect(isFieldOverridden(f.viewer, reloadedPath, 'Drive', 'TargetSpeed')).toBe(true);
    expect(project!.writes.every(write => write.relPath === DOC_PATH)).toBe(true);
  });

  it.each(['placed', 'nested'] as const)('%s: MCP component.setFields records the same numeric override and undo step', async kind => {
    const f = await fixture(kind, true, { componentType: 'Drive', field: 'TargetSpeed', value: 100, nodeName: 'A1' });
    mountInspector(f);
    ensureComponentCommandsRegistered(); setCommandStepHooks(null); setGatewayCommandClassesState('none');
    const path = f.registry.getPathForNode(f.owner)!;
    const outer = f.registry.getNodeByAddress('outer')!;
    const key = `${kind === 'nested' ? 'inner' : ''}#nid-addressed-axis-1`;
    await act(async () => {
      const result = JSON.parse(await new McpCommandTools(() => f.viewer).webExecute('component.setFields',
        JSON.stringify({ path, type: 'Drive', props: JSON.stringify({ TargetSpeed: 375 }) })));
      expect(result.value).toMatchObject({ applied: { TargetSpeed: 375 }, rejected: [] });
    });
    expect(f.store.document.ops).toHaveLength(1);
    expect(f.owner.userData.realvirtual.Drive.TargetSpeed).toBe(375);
    expect(getAssetOverrides(outer)?.byAddress[key]?.Drive?.TargetSpeed).toBe(375);
    expect(isFieldOverridden(f.viewer, path, 'Drive', 'TargetSpeed')).toBe(true);
    expect(await screen.findByRole('button', { name: 'reset TargetSpeed to default' })).toBeDefined();
    if (kind === 'nested') expect(getAssetOverrides(f.registry.getNodeByAddress('inner', 'outer')!)).toBeNull();
    await act(async () => { await f.store.undo(); });
    expect(f.owner.userData.realvirtual.Drive.TargetSpeed).toBe(100); expect(getAssetOverrides(outer)).toBeNull();
    expect(isFieldOverridden(f.viewer, path, 'Drive', 'TargetSpeed')).toBe(false);
    await act(async () => { await f.store.redo(); });
    expect(f.owner.userData.realvirtual.Drive.TargetSpeed).toBe(375);
    expect(getAssetOverrides(outer)?.byAddress[key]?.Drive?.TargetSpeed).toBe(375);
  });

  it.each(['field', 'component'] as const)('mounted planner Revert of a placed %s override restores the live record on undo', async reset => {
    const f = await fixture('nested', true, { componentType: 'Drive', field: 'TargetSpeed', value: 100, nodeName: 'A1' });
    mountInspector(f);
    const path = f.registry.getPathForNode(f.owner)!;
    const outer = f.registry.getNodeByAddress('outer')!;
    await editTargetSpeed(f, 250);
    const before = structuredClone(getAssetOverrides(outer));
    expect(before?.byAddress['inner#nid-addressed-axis-1']?.Drive?.TargetSpeed).toBe(250);
    fireEvent.click(await screen.findByRole('button', { name: reset === 'field'
      ? 'reset TargetSpeed to default' : 'Reset 1 override for Drive' }));
    await act(async () => { await f.store.document.whenIdle(); });
    expect(f.store.document.ops).toHaveLength(2);
    expect(f.owner.userData.realvirtual.Drive.TargetSpeed).toBe(100);
    expect(getAssetOverrides(outer)).toBeNull();
    expect(isFieldOverridden(f.viewer, path, 'Drive', 'TargetSpeed')).toBe(false);
    await act(async () => { await f.store.undo(); });
    expect(f.owner.userData.realvirtual.Drive.TargetSpeed).toBe(250);
    expect(getAssetOverrides(outer)).toEqual(before);
    expect(isFieldOverridden(f.viewer, path, 'Drive', 'TargetSpeed')).toBe(true);
    expect(await screen.findByRole('button', { name: 'reset TargetSpeed to default' })).toBeDefined();
    await act(async () => { await f.store.redo(); });
    expect(f.owner.userData.realvirtual.Drive.TargetSpeed).toBe(100);
    expect(getAssetOverrides(outer)).toBeNull();
    expect(screen.queryByRole('button', { name: 'reset TargetSpeed to default' })).toBeNull();
  });

  describe.each(['placed', 'nested'] as const)('%s: planner Revert after save and reopen', kind => {
    it.each(['field', 'component', 'node'] as const)('%s reset clears a file-only override in one undo step', async reset => {
      const f = await fixture(kind, true, { componentType: 'Drive', field: 'TargetSpeed', value: 100, nodeName: 'A1' });
      mountInspector(f);
      await editTargetSpeed(f, 250);
      cleanup();
      f.plugin.dispose();
      vi.mocked(f.viewer.getPlugin).mockRestore();
      expect(await f.store.save()).toBe('saved');
      const key = `${kind === 'nested' ? 'inner' : ''}#nid-addressed-axis-1`;
      const savedOuter = jsonNodes(project!.files.get(DOC_PATH)!)
        .find(n => (n.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === 'outer')!;
      expect(savedOuter.extras).toMatchObject({ realvirtual: { AssetOverrides: { byAddress: { [key]: { Drive: { TargetSpeed: 250 } } } } } });
      expect(savedOuter.children ?? []).toEqual([]);
      await f.store.openDocument(DOC_ID, { updateUrl: false });
      await f.viewer.whenSceneReady();
      // Use a fresh inspector and the nodes loaded from the saved backend bytes;
      // no optimistic overlay from the original edit may supply the reset fields.
      const registry = f.viewer.registry!;
      const owner = registry.getNodeByAddress('nid-addressed-axis-1', f.occurrence)!;
      const reopened = { ...f, registry, owner, plugin: new RvExtrasEditorPlugin() };
      mountInspector(reopened);
      const path = registry.getPathForNode(owner)!;
      const outer = registry.getNodeByAddress('outer')!;
      const before = structuredClone(getAssetOverrides(outer));
      const live = () => (registry.getByPath('Drive', path) as RVDrive).TargetSpeed;
      expect(before?.byAddress[key]?.Drive?.TargetSpeed).toBe(250);
      expect(owner.userData.realvirtual.Drive.TargetSpeed).toBe(250); expect(live()).toBe(250);
      expect(f.store.document.ops).toHaveLength(0);
      expect(sceneOverlayOverriddenFields(f.viewer, path, 'Drive')).toEqual([]);
      expect(isFieldOverridden(f.viewer, path, 'Drive', 'TargetSpeed')).toBe(true);
      expect(await screen.findByRole('button', { name: 'reset TargetSpeed to default' })).toBeDefined();
      // The existing inspector footer owns the node-level reset. Saved instance
      // overrides must count there even though the reopened op overlay is empty.
      expect(screen.getAllByText('1 override')).toHaveLength(2);
      expect(within(screen.getByRole('button', { name: 'Reset 1 override for Drive' }))
        .getByText('1 override')).toBeDefined();
      expect(within(screen.getByRole('button', { name: 'Reset All' }).closest('div')!)
        .getByText('1 override')).toBeDefined();
      expect(await screen.findByRole('button', { name: 'Reset All' })).toBeDefined();
      fireEvent.click(await screen.findByRole('button', { name: reset === 'field'
        ? 'reset TargetSpeed to default' : reset === 'component' ? 'Reset 1 override for Drive' : 'Reset All' }));
      await act(async () => { await f.store.document.whenIdle(); });
      expect(f.store.document.ops).toHaveLength(1);
      expect(owner.userData.realvirtual.Drive.TargetSpeed).toBe(100); expect(live()).toBe(100);
      expect(getAssetOverrides(outer)).toBeNull();
      expect(isFieldOverridden(f.viewer, path, 'Drive', 'TargetSpeed')).toBe(false);
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: 'reset TargetSpeed to default' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Reset 1 override for Drive' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Reset All' })).toBeNull();
        expect(screen.getByText('No overrides')).toBeDefined();
      });
      if (kind === 'nested') expect(getAssetOverrides(registry.getNodeByAddress('inner', 'outer')!)).toBeNull();
      await act(async () => { await f.store.undo(); });
      expect(owner.userData.realvirtual.Drive.TargetSpeed).toBe(250); expect(live()).toBe(250);
      expect(getAssetOverrides(outer)).toEqual(before);
      expect(isFieldOverridden(f.viewer, path, 'Drive', 'TargetSpeed')).toBe(true);
      expect(await screen.findByRole('button', { name: 'reset TargetSpeed to default' })).toBeDefined();
      expect(await screen.findByRole('button', { name: 'Reset 1 override for Drive' })).toBeDefined();
      expect(await screen.findByRole('button', { name: 'Reset All' })).toBeDefined();
      expect(screen.getAllByText('1 override')).toHaveLength(2);
      expect(within(screen.getByRole('button', { name: 'Reset 1 override for Drive' }))
        .getByText('1 override')).toBeDefined();
      expect(within(screen.getByRole('button', { name: 'Reset All' }).closest('div')!)
        .getByText('1 override')).toBeDefined();
      await act(async () => { await f.store.redo(); });
      expect(owner.userData.realvirtual.Drive.TargetSpeed).toBe(100); expect(live()).toBe(100);
      expect(getAssetOverrides(outer)).toBeNull();
      expect(isFieldOverridden(f.viewer, path, 'Drive', 'TargetSpeed')).toBe(false);
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: 'reset TargetSpeed to default' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Reset 1 override for Drive' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Reset All' })).toBeNull();
        expect(screen.getByText('No overrides')).toBeDefined();
      });
      expect(project!.writes.every(write => write.relPath === DOC_PATH)).toBe(true);
    });
  });

  // Written before opening the editor-only gate. The planner runs this regression.
  it.each(['placed', 'nested'] as const)('RR1: %s library robot stores an array override on the outermost placement', async kind => {
    const f = await fixture(kind); render(f.view());
    await addAxis('A1'); await f.settle();
    const expected = [ref(`${f.occurrence}#nid-addressed-axis-1`)];
    expect(f.axis()).toEqual(expected);
    expect(fieldReferenceContext(f.owner, 'RobotIK', 'Axis')).toEqual({ occurrence: '' });
    expect(f.store.document.ops).toHaveLength(1);
    const placement = f.registry.getNodeByAddress('outer')!;
    const key = kind === 'nested' ? `inner#${ROBOT_ID}` : `#${ROBOT_ID}`;
    expect(getAssetOverrides(placement)?.byAddress[key]?.RobotIK?.Axis).toEqual(expected);
    await f.store.undo(); expect(f.axis()).toEqual([]);
    expect(getAssetOverrides(placement)).toBeNull();
    await f.store.redo(); expect(f.axis()).toEqual(expected);
    expect(getAssetOverrides(placement)?.byAddress[key]?.RobotIK?.Axis).toEqual(expected);
    expect(await f.store.save()).toBe('saved');
    const bytes = project!.files.get(DOC_PATH)!;
    const outer = jsonNodes(bytes).find(n => (n.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === 'outer');
    const extras = outer?.extras as { realvirtual?: { AssetOverrides?: { byAddress?: Record<string, { RobotIK?: { Axis?: unknown } }> } } };
    expect(extras.realvirtual?.AssetOverrides?.byAddress?.[key]?.RobotIK?.Axis).toEqual(expected);
    expect(outer?.children ?? []).toEqual([]);
    if (kind === 'nested') expect(getAssetOverrides(f.registry.getNodeByAddress('inner', 'outer')!)).toBeNull();
    cleanup();
    await f.store.openDocument(DOC_ID, { updateUrl: false }); await f.viewer.whenSceneReady();
    const reloadedRegistry = f.viewer.registry!;
    const reloaded = reloadedRegistry.getNodeByAddress(ROBOT_ID, f.occurrence)!;
    expect(reloaded.userData.realvirtual.RobotIK.Axis).toEqual(expected);
    const context = fieldReferenceContext(reloaded, 'RobotIK', 'Axis');
    const resolved = reloadedRegistry.readStoredRef(reloaded, expected[0], context ? { context } : undefined);
    expect(resolved.status).toBe('resolved');
    if (resolved.status === 'resolved') expect(resolved.node).toBe(reloadedRegistry.getNodeByAddress('nid-addressed-axis-1', f.occurrence));
    expect(project!.writes.every(write => write.relPath === DOC_PATH)).toBe(true);
  });

  it('placed list choices keep separate history steps and restore the previous override', async () => {
    const f = await fixture('placed'); const ui = render(f.view());
    const outer = f.registry.getNodeByAddress('outer')!;
    const stored = () => getAssetOverrides(outer)?.byAddress[`#${ROBOT_ID}`]?.RobotIK?.Axis;
    const first = [ref('outer#nid-addressed-axis-1')];
    const second = [...first, ref('outer#nid-addressed-axis-2')];
    await addAxis('A1'); await f.settle(); ui.rerender(f.view());
    await addAxis('A2'); await f.settle();
    expect(f.store.document.ops).toHaveLength(2);
    expect(stored()).toEqual(second);
    await f.store.undo(); expect(f.axis()).toEqual(first); expect(stored()).toEqual(first);
    await f.store.undo(); expect(f.axis()).toEqual([]); expect(getAssetOverrides(outer)).toBeNull();
    await f.store.redo(); expect(f.axis()).toEqual(first); expect(stored()).toEqual(first);
    await f.store.redo(); expect(f.axis()).toEqual(second); expect(stored()).toEqual(second);
    const path = f.registry.getPathForNode(f.owner)!;
    await f.store.applyOp({ id: 'unset-axis-override', ts: Date.now(), schemaV: 1,
      kind: 'unsetField', nodePath: path, componentType: 'RobotIK', fieldName: 'Axis', prev: second });
    expect(f.axis()).toEqual([]); expect(getAssetOverrides(outer)).toBeNull();
    await f.store.undo(); expect(f.axis()).toEqual(second); expect(stored()).toEqual(second);
    await f.store.redo(); expect(f.axis()).toEqual([]); expect(getAssetOverrides(outer)).toBeNull();
  });

  it('project robot: empty list, ordered picks, normal field writes, undo/redo and clearing', async () => {
    const f = await fixture('project'); const ui = render(f.view());
    expect(f.axis()).toEqual([]); expect(f.store.document.ops).toHaveLength(0);
    await addAxis('A2'); await f.settle(); ui.rerender(f.view());
    await addAxis('A1'); await f.settle(); ui.rerender(f.view());
    expect(f.axis()).toEqual([ref('#nid-addressed-axis-2'), ref('#nid-addressed-axis-1')]);
    fireEvent.click(screen.getByRole('button', { name: 'Axis: move 2 up' })); await f.settle(); ui.rerender(f.view());
    expect(f.axis()).toEqual([ref('#nid-addressed-axis-1'), ref('#nid-addressed-axis-2')]);
    expect(f.store.document.ops).toHaveLength(3);
    await f.store.undo(); expect(f.axis()).toEqual([ref('#nid-addressed-axis-2'), ref('#nid-addressed-axis-1')]);
    await f.store.redo(); ui.rerender(f.view());
    // MUI chips support Delete/Backspace; no pointer-only removal is needed.
    fireEvent.keyDown(screen.getByRole('button', { name: 'A1' }), { key: 'Delete' }); await f.settle(); ui.rerender(f.view());
    fireEvent.keyDown(screen.getByRole('button', { name: 'A2' }), { key: 'Delete' }); await f.settle();
    expect(f.axis()).toEqual([]);
    expect(getAssetOverrides(f.owner)).toBeNull();
    cleanup(); expect(await f.store.save()).toBe('saved');
    await f.store.openDocument(DOC_ID, { updateUrl: false }); await f.viewer.whenSceneReady();
    const reloaded = f.viewer.registry!.getNodeByAddress(ROBOT_ID)!;
    expect(reloaded.userData.realvirtual.RobotIK.Axis).toEqual([]);
    expect(getAssetOverrides(reloaded)).toBeNull();
  });

  it.each(['placed', 'nested'] as const)('%s: the first reorder keeps all authored addresses in the outer document', async kind => {
    const f = await fixture(kind, false); render(f.view());
    fireEvent.click(await screen.findByRole('button', { name: 'Axis: move 2 up' })); await f.settle();
    const ids = [2, 1, 3, 4, 5, 6];
    expect(f.axis()).toEqual(ids.map(id => ref(`${f.occurrence}#nid-addressed-axis-${id}`)));
    for (const [i, reference] of f.axis().entries()) {
      const result = f.registry.readStoredRef(f.owner, reference, { context: { occurrence: '' } });
      expect(result.status).toBe('resolved');
      if (result.status === 'resolved') expect(result.node).toBe(f.registry.getNodeByAddress(`nid-addressed-axis-${ids[i]}`, f.occurrence));
    }
    await f.store.undo();
    expect(f.axis()).toEqual([1, 2, 3, 4, 5, 6].map(id => ref(`#nid-addressed-axis-${id}`)));
    await f.store.redo(); expect(f.axis()).toEqual(ids.map(id => ref(`${f.occurrence}#nid-addressed-axis-${id}`)));
  });

  it.each(['placed', 'nested'] as const)('%s: a declared single Drive reference uses one outermost override and undo', async kind => {
    const type = 'LogicStep_DriveToPosition';
    const f = await fixture(kind, true, { componentType: type, field: 'drive', value: null });
    render(f.view());
    const picker = await screen.findByRole('button', { name: 'drive: choose Drive' });
    expect(picker.textContent).toContain('— none —');
    fireEvent.click(picker);
    await screen.findByRole('listbox');
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /^(?:Use )?A2$/ }));
    await waitFor(() => expect(f.owner.userData.realvirtual[type].drive).toEqual(ref(`${f.occurrence}#nid-addressed-axis-2`)));
    // Scalar callbacks preserve their optimistic shape. Wait for the real op,
    // rather than treating the synchronous userData update as a stored override.
    await f.store.document.whenIdle();
    expect(f.dispatch).toHaveBeenLastCalledWith('component.setFields', expect.objectContaining({ path: f.registry.getPathForNode(f.owner), type }), expect.objectContaining({ origin: 'ui' }));
    expect(f.store.document.ops).toHaveLength(1);
    const outer = f.registry.getNodeByAddress('outer')!;
    const key = kind === 'nested' ? `inner#${ROBOT_ID}` : `#${ROBOT_ID}`;
    expect(getAssetOverrides(outer)?.byAddress[key]?.[type]?.drive).toEqual(ref(`${f.occurrence}#nid-addressed-axis-2`));
    expect(fieldReferenceContext(f.owner, type, 'drive')).toEqual({ occurrence: '' });
    if (kind === 'nested') expect(getAssetOverrides(f.registry.getNodeByAddress('inner', 'outer')!)).toBeNull();
    await f.store.undo();
    expect(f.owner.userData.realvirtual[type].drive).toBeNull();
    expect(getAssetOverrides(outer)).toBeNull();
  });

  it('the mounted PropertyInspector commits one outermost override and displays an awaited op refusal', async () => {
    const f = await fixture('nested'); mountInspector(f);
    await addAxis('A1');
    const expected = [ref('outer/inner#nid-addressed-axis-1')];
    await waitFor(() => expect(f.axis()).toEqual(expected));
    expect(await screen.findByRole('button', { name: 'A1' })).toBeDefined();
    expect(f.store.document.ops).toHaveLength(1);
    const outer = f.registry.getNodeByAddress('outer')!;
    expect(getAssetOverrides(outer)?.byAddress[`inner#${ROBOT_ID}`]?.RobotIK?.Axis).toEqual(expected);
    expect(getAssetOverrides(f.registry.getNodeByAddress('inner', 'outer')!)).toBeNull();
    // A refused awaited operation must preserve userData, overrides and history.
    // The command captures its own adapter; inject at the underlying document boundary.
    const refused = vi.spyOn(f.store, 'applyOp').mockRejectedValueOnce(new Error('Axis fixture: document write refused'));
    await addAxis('A2');
    expect((await screen.findByRole('alert')).textContent).toContain('Axis fixture: document write refused');
    expect(refused).toHaveBeenCalledTimes(1);
    expect(f.axis()).toEqual(expected); expect(f.store.document.ops).toHaveLength(1);
    expect(getAssetOverrides(outer)?.byAddress[`inner#${ROBOT_ID}`]?.RobotIK?.Axis).toEqual(expected);
    await act(async () => { await f.store.undo(); });
    expect(f.axis()).toEqual([]); expect(getAssetOverrides(outer)).toBeNull();
  });

  it.each(['placed', 'nested'] as const)('%s: moving a2 up keeps an unresolved entry verbatim at its authored position in the bake', async kind => {
    const unresolved = { type: 'ComponentReference', componentType: 'Drive',
      unresolvedPath: 'MissingAxis', reason: 'missing' };
    const authored = [ref('#nid-addressed-axis-1'), ref('#nid-addressed-axis-2'), unresolved, ref('#nid-addressed-axis-3')];
    const f = await fixture(kind, false, { componentType: 'RobotIK', field: 'Axis', value: authored });
    expect(f.axis()).toEqual(authored);
    const unresolvedBefore = JSON.stringify(f.axis()[2]);
    render(f.view());
    expect(await screen.findByText('MissingAxis')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Axis: move 2 up' })); await f.settle();
    const expected = [ref(`${f.occurrence}#nid-addressed-axis-2`), ref(`${f.occurrence}#nid-addressed-axis-1`),
      unresolved, ref(`${f.occurrence}#nid-addressed-axis-3`)];
    expect(f.axis()).toEqual(expected);
    expect(JSON.stringify(f.axis()[2])).toBe(unresolvedBefore);
    const key = `${kind === 'nested' ? 'inner' : ''}#${ROBOT_ID}`;
    expect(getAssetOverrides(f.registry.getNodeByAddress('outer')!)?.byAddress[key]?.RobotIK?.Axis).toEqual(expected);
    expect(f.store.document.ops).toHaveLength(1);
    // Bake without saving, so the save floor does not consume the reorder's undo.
    const baked = await (f.store as unknown as { _bakeCurrent(): Promise<Uint8Array | null> })._bakeCurrent();
    expect(baked).not.toBeNull();
    const outer = jsonNodes(baked!).find(n => (n.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === 'outer')!;
    const extras = outer.extras as { realvirtual: { AssetOverrides: { byAddress: Record<string, { RobotIK: { Axis: unknown[] } }> } } };
    const serialized = extras.realvirtual.AssetOverrides.byAddress[key].RobotIK.Axis;
    expect(serialized).toEqual(expected);
    expect(JSON.stringify(serialized[2])).toBe(unresolvedBefore);
    expect(outer.children ?? []).toEqual([]);
    await f.store.undo(); expect(f.axis()).toEqual(authored);
    expect(JSON.stringify(f.axis()[2])).toBe(unresolvedBefore);
    expect(getAssetOverrides(f.registry.getNodeByAddress('outer')!)).toBeNull();
    await f.store.redo(); expect(f.axis()).toEqual(expected);
    expect(JSON.stringify(f.axis()[2])).toBe(unresolvedBefore);
  });

  it('a placed reorder preserves an unresolvedPath verbatim; undo then save removes the serialized override entry', async () => {
    const unresolved = { type: 'ComponentReference', componentType: 'Drive',
      unresolvedPath: 'MissingAxis', reason: 'missing' };
    const authored = [ref('#nid-addressed-axis-1'), unresolved, ref('#nid-addressed-axis-2')];
    const f = await fixture('nested', false, { componentType: 'RobotIK', field: 'Axis', value: authored });
    expect(f.axis()).toEqual(authored);
    // Keep a separate project edit dirty after undoing the reorder, so the
    // final save really writes the document instead of returning a clean no-op.
    const decoy = f.registry.getNodeByAddress('nid-addressed-axis-1')!;
    await f.store.applyOp({ id: 'edit-project-drive', ts: Date.now(), schemaV: 1,
      kind: 'setField', nodePath: f.registry.getPathForNode(decoy)!, componentType: 'Drive',
      fieldName: 'TargetSpeed', value: 125, prev: decoy.userData.realvirtual.Drive.TargetSpeed });
    const unresolvedBefore = JSON.stringify(f.axis()[1]);
    render(f.view());
    expect(await screen.findByText('MissingAxis')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Axis: move 2 up' })); await f.settle();
    const expected = [unresolved, ref('outer/inner#nid-addressed-axis-1'), ref('outer/inner#nid-addressed-axis-2')];
    expect(f.axis()).toEqual(expected);
    expect(JSON.stringify(f.axis()[0])).toBe(unresolvedBefore);
    expect(f.store.document.ops).toHaveLength(2);
    cleanup();
    // Bake through the production save serializer without committing: save()
    // advances the planner's undo floor and would make the next undo a no-op.
    const baked = await (f.store as unknown as { _bakeCurrent(): Promise<Uint8Array | null> })._bakeCurrent();
    expect(baked).not.toBeNull();
    const serializedOuter = (bytes: Uint8Array) => jsonNodes(bytes)
      .find(n => (n.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === 'outer')!
      .extras as { realvirtual: { AssetOverrides?: { byAddress: Record<string, { RobotIK?: { Axis?: unknown } }> } } };
    expect(serializedOuter(baked!).realvirtual.AssetOverrides?.byAddress[`inner#${ROBOT_ID}`]?.RobotIK?.Axis).toEqual(expected);
    expect(f.store.canUndo()).toBe(true);
    await f.store.undo(); expect(f.axis()).toEqual(authored);
    expect(JSON.stringify(f.axis()[1])).toBe(unresolvedBefore);
    expect(f.store.document.ops).toHaveLength(1);
    expect(getAssetOverrides(f.registry.getNodeByAddress('outer')!)).toBeNull();
    expect(await f.store.save()).toBe('saved');
    expect(serializedOuter(project!.files.get(DOC_PATH)!).realvirtual).not.toHaveProperty('AssetOverrides');
    await f.store.openDocument(DOC_ID, { updateUrl: false }); await f.viewer.whenSceneReady();
    const reloaded = f.viewer.registry!.getNodeByAddress(ROBOT_ID, 'outer/inner')!;
    expect(reloaded.userData.realvirtual.RobotIK.Axis).toEqual(authored);
    expect(f.viewer.registry!.getNodeByAddress('nid-addressed-axis-1')!.userData.realvirtual.Drive.TargetSpeed).toBe(125);
    expect(getAssetOverrides(f.viewer.registry!.getNodeByAddress('outer')!)).toBeNull();
  });

  it('asset editor keeps the standard picker and writes into its own document history', async () => {
    const f = await fixture('project');
    const doc = scratchAssetDocument(f.viewer, 'AxisEditor'); disposers.push(() => doc.dispose());
    setActiveAssetContext({ viewer: f.viewer, doc });
    vi.spyOn(f.viewer.modes, 'activeMode', 'get').mockReturnValue('editor');
    const writes: Promise<void>[] = [];
    const setField = vi.fn((p: string, c: string, field: string, value: unknown, prev: unknown) => {
      const write = doc.setField(p, c, field, value, prev); writes.push(write); return write;
    });
    const setFieldAsync = vi.fn((p: string, c: string, field: string, value: unknown, prev: unknown) => doc.setFieldAwaited(p, c, field, value, prev));
    setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc,
      setField, setFieldAsync,
      unsetField: (p, c, field, prev) => doc.unsetField(p, c, field, prev),
      withTransaction: (label, fn) => doc.withTransaction(label, fn) });
    render(f.view()); await addAxis('A1'); await f.settle();
    await Promise.all(writes);
    expect(f.axis()).toEqual([ref('#nid-addressed-axis-1')]);
    expect(f.dispatch).toHaveBeenLastCalledWith('editor.setField', expect.objectContaining({ componentType: 'RobotIK', fieldName: 'Axis' }), expect.objectContaining({ origin: 'ui' }));
    expect(setField).not.toHaveBeenCalled(); expect(setFieldAsync).not.toHaveBeenCalled();
    expect(f.store.document.ops).toHaveLength(0);
    await doc.undo(); expect(f.axis()).toEqual([]);
    await doc.redo(); expect(f.axis()).toEqual([ref('#nid-addressed-axis-1')]);
  });

  it('asset editor single references use the command, retain their override badge, and undo/redo in the asset document', async () => {
    const type = 'LogicStep_DriveToPosition';
    const f = await fixture('nested', true, { componentType: type, field: 'drive', value: null });
    const doc = scratchAssetDocument(f.viewer, 'SingleReferenceEditor'); disposers.push(() => doc.dispose());
    setActiveAssetContext({ viewer: f.viewer, doc });
    setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc,
      setField: (p, c, field, value, prev) => doc.setField(p, c, field, value, prev),
      setFieldAsync: (p, c, field, value, prev) => doc.setFieldAwaited(p, c, field, value, prev),
      unsetField: (p, c, field, prev) => doc.unsetField(p, c, field, prev),
      withTransaction: (label, fn) => doc.withTransaction(label, fn) });
    mountInspector(f, 'editor');
    const path = f.registry.getPathForNode(f.owner)!;
    fireEvent.click(await screen.findByRole('button', { name: 'drive: choose Drive' }));
    fireEvent.click(await screen.findByRole('option', { name: /^(?:Use )?A2$/ }));
    await f.settle();
    expect(f.dispatch).toHaveBeenLastCalledWith('editor.setField', expect.objectContaining({ path, componentType: type, fieldName: 'drive' }), expect.objectContaining({ origin: 'ui' }));
    expect(f.owner.userData.realvirtual[type].drive).toEqual(ref('outer/inner#nid-addressed-axis-2'));
    expect(f.plugin.getSnapshot().overlay?.nodes[path]?.[type]).toBeUndefined();
    expect(isFieldOverridden(f.viewer, path, type, 'drive')).toBe(true);
    expect(await screen.findByRole('button', { name: `Reset 1 override for ${type}` })).toBeDefined();
    expect(screen.getByRole('button', { name: 'reset drive to default' })).toBeDefined();
    expect(f.store.document.ops).toHaveLength(0);
    await act(async () => { await doc.undo(); });
    expect(f.owner.userData.realvirtual[type].drive).toBeNull();
    expect(isFieldOverridden(f.viewer, path, type, 'drive')).toBe(false);
    await waitFor(() => expect(screen.queryByRole('button', { name: `Reset 1 override for ${type}` })).toBeNull());
    expect(screen.queryByRole('button', { name: 'reset drive to default' })).toBeNull();
    await act(async () => { await doc.redo(); });
    expect(f.owner.userData.realvirtual[type].drive).toEqual(ref('outer/inner#nid-addressed-axis-2'));
    expect(isFieldOverridden(f.viewer, path, type, 'drive')).toBe(true);
    expect(await screen.findByRole('button', { name: 'reset drive to default' })).toBeDefined();
  });

  it.each(['admission', 'operation'] as const)('the mounted inspector sends struct lists through the scene command and preserves them on nested %s refusal', async failure => {
    const componentType = 'WebStartLayout';
    const initial = [{ Kind: 'problems', Target: { type: 'ComponentReference', componentType: '', address: '#nid-addressed-axis-1' } }];
    const f = await fixture('nested', true, { componentType, field: 'Panels', value: initial });
    mountInspector(f);
    const panels = () => f.owner.userData.realvirtual.WebStartLayout.Panels;
    const outer = f.registry.getNodeByAddress('outer')!;
    const stored = () => getAssetOverrides(outer)?.byAddress[`inner#${ROBOT_ID}`]?.WebStartLayout?.Panels;
    // The first mount loads the lazy struct-list editor cold; give it more than the default 1 s (flake on desktopmsi, 09.12.).
    fireEvent.click(await screen.findByRole('button', { name: 'Unlink A1' }, { timeout: 10_000 }));
    await f.settle();
    const cleared = [{ Kind: 'problems', Target: null }];
    expect(panels()).toEqual(cleared); expect(stored()).toEqual(cleared);
    expect(f.store.document.ops).toHaveLength(1);
    expect(f.dispatch).toHaveBeenCalledExactlyOnceWith('component.setFields', {
      path: f.registry.getPathForNode(f.owner), type: componentType, props: JSON.stringify({ Panels: cleared }),
    }, expect.objectContaining({ viewer: f.viewer, origin: 'ui' }));
    expect(await f.dispatch.mock.results[0].value).toMatchObject({ ok: true, value: { applied: { Panels: cleared }, rejected: [] } });
    expect(f.edit).not.toHaveBeenCalled();
    await act(async () => { await f.store.undo(); });
    expect(panels()).toEqual(initial); expect(stored()).toBeUndefined();
    expect(await screen.findByRole('button', { name: 'A1' })).toBeTruthy();
    await act(async () => { await f.store.redo(); });
    expect(panels()).toEqual(cleared); expect(stored()).toEqual(cleared);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'A1' })).toBeNull());

    const before = structuredClone(panels()), override = structuredClone(getAssetOverrides(outer));
    const active = getActiveEditTarget(), reason = `Panels: nested ${failure} refusal`;
    const refusedOp = failure === 'operation' ? vi.spyOn(f.store, 'applyOp').mockRejectedValueOnce(new Error(reason)) : null;
    if (failure === 'admission') act(() => setActiveEditTarget({ ...bindEditTarget(active), trySetField: () => ({ ok: false, reason }) }));
    fireEvent.click(await screen.findByRole('button', { name: 'Panels[0].Target: choose node' }));
    fireEvent.click(await screen.findByRole('option', { name: 'A2' }));
    await f.settle();
    const result = await f.dispatch.mock.results[1].value;
    expect(result).toMatchObject(failure === 'admission'
      ? { ok: true, value: { rejected: [{ field: 'Panels', reason }] } }
      : { ok: true, value: { ok: false, reason } });
    const alerts = await screen.findAllByRole('alert');
    expect(alerts.some(alert => alert.textContent?.includes(reason))).toBe(true);
    expect(panels()).toEqual(before); expect(getAssetOverrides(outer)).toEqual(override);
    expect(f.store.document.ops).toHaveLength(1);
    expect(f.dispatch).toHaveBeenCalledTimes(2); expect(f.edit).not.toHaveBeenCalled();
    if (refusedOp) expect(refusedOp).toHaveBeenCalledTimes(1);
    // The failed edit did not add a history step: one undo still reverses the clear.
    await act(async () => { await f.store.undo(); });
    expect(panels()).toEqual(initial); expect(stored()).toBeUndefined();
  });

  it('the real scene command returns a nested rejection; the row reports it without changing value or history', async () => {
    const f = await fixture('project', false), before = structuredClone(f.axis());
    const active = getActiveEditTarget();
    setActiveEditTarget({ ...bindEditTarget(active), trySetField: () => ({ ok: false, reason: 'Nested reference refusal' }) });
    render(f.view());
    fireEvent.click(await screen.findByRole('button', { name: 'Unlink A1' }));
    await f.settle();
    expect((await screen.findByRole('alert')).textContent).toContain('Nested reference refusal');
    expect(f.axis()).toEqual(before); expect(f.store.document.ops).toHaveLength(0);
    const result = await f.dispatch.mock.results[0].value;
    expect(result).toMatchObject({ ok: true, value: { rejected: [{ field: 'Axis', reason: 'Nested reference refusal' }] } });
  });

  it.each(['array', 'single'] as const)('variant: the %s picker is read-only with a reason and no pending confirmation', async kind => {
    const type = 'LogicStep_DriveToPosition';
    const f = await fixture('nested', false, kind === 'single' ? { componentType: type, field: 'drive', value: null } : undefined);
    const setField = vi.fn(), setFieldAsync = vi.fn(async () => {}), trySetField = vi.fn(() => ({ ok: true as const }));
    setActiveEditTarget({ ...bindEditTarget(getActiveEditTarget()), persistsTo: 'variant', setField, setFieldAsync, trySetField });
    render(f.view());
    const picker = await screen.findByRole('button', { name: kind === 'array' ? 'Axis: add Drive' : 'drive: choose Drive' });
    expect((picker as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('note').textContent).toContain('Reference editing is read-only in a variant. Switch to Base');
    fireEvent.click(picker); expect(screen.queryByRole('listbox')).toBeNull();
    if (kind === 'array') {
      const move = screen.getByRole('button', { name: 'Axis: move 2 up' });
      expect((move as HTMLButtonElement).disabled).toBe(true); fireEvent.click(move);
    }
    expect(f.edit).not.toHaveBeenCalled(); expect(trySetField).not.toHaveBeenCalled();
    expect(setField).not.toHaveBeenCalled(); expect(setFieldAsync).not.toHaveBeenCalled();
    expect(f.store.document.ops).toHaveLength(0);
    expect(f.plugin.getFieldEditState(f.registry.getPathForNode(f.owner)!, kind === 'array' ? 'RobotIK' : type,
      kind === 'array' ? 'Axis' : 'drive')).toBeUndefined();
    expect(screen.queryByRole('button', { name: /confirm|cancel/i })).toBeNull();
  });

  it('updates the existing picker on transient and saved scene notifications without a parent rerender', async () => {
    const f = await fixture('project', false); render(f.view());
    const picker = await screen.findByRole('button', { name: 'Axis: add Drive' });
    expect((picker as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { f.store.markGlbActive(f.viewer.currentModelUrl!, 'Transient fixture', { transient: true }); });
    expect((picker as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('note').textContent).toContain('document is not saveable');
    await act(async () => { f.store.markGlbActive(f.viewer.currentModelUrl!, 'Saved fixture', { transient: false }); });
    expect((picker as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByRole('note')).toBeNull(); expect(f.edit).not.toHaveBeenCalled();
  });

  it('updates the existing picker when a project notification changes backend write capability', async () => {
    const f = await fixture('project');
    const projectStore = getProjectStore(), subscribe = projectStore.subscribe;
    const listeners = new Set<() => void>();
    vi.spyOn(projectStore, 'subscribe').mockImplementation(listener => {
      listeners.add(listener); const off = subscribe(listener);
      return () => { listeners.delete(listener); off(); };
    });
    render(f.view());
    const picker = await screen.findByRole('button', { name: 'Axis: add Drive' });
    expect((picker as HTMLButtonElement).disabled).toBe(false);
    const notify = async (writable: boolean) => act(async () => {
      Object.defineProperty(project!.backend, 'writable', { value: writable, configurable: true });
      listeners.forEach(listener => listener());
    });
    await notify(false);
    expect((picker as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('note').textContent).toContain('document is not saveable');
    await notify(true);
    expect((picker as HTMLButtonElement).disabled).toBe(false); expect(screen.queryByRole('note')).toBeNull();
  });

  it('refuses a bare path and a list containing a bare path without a history entry', async () => {
    const f = await fixture('placed');
    for (const value of ['Robot/A1', ['Robot/A1']]) {
      expect(f.plugin.updateOverlayField(f.registry.getPathForNode(f.owner)!, 'RobotIK', 'Axis', value)).toBe(false);
      expect(f.plugin.lastRefusal).toContain('bare string is not accepted');
    }
    expect(f.axis()).toEqual([]); expect(f.store.document.ops).toHaveLength(0);
  });

  it.each(['transient', 'read-only-project'] as const)('%s: disabled picker with a visible saveability reason', async kind => {
    const f = await fixture('project', false);
    if (kind === 'transient') f.store.markGlbActive(f.viewer.currentModelUrl!, 'Transient fixture', { transient: true });
    else Object.defineProperty(project!.backend, 'writable', { value: false, configurable: true });
    render(f.view());
    const picker = await screen.findByRole('button', { name: 'Axis: add Drive' });
    expect((picker as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByRole('note').some(note => note.textContent?.includes('document is not saveable'))).toBe(true);
    const move = screen.getByRole('button', { name: 'Axis: move 2 up' });
    expect((move as HTMLButtonElement).disabled).toBe(true); fireEvent.click(move);
    fireEvent.click(picker); expect(screen.queryByRole('listbox')).toBeNull();
    expect(f.writes).toHaveLength(0);
    expect(f.axis()).toEqual([1, 2, 3, 4, 5, 6].map(id => ref(`#nid-addressed-axis-${id}`)));
  });

  it('keeps missing entries visible and lists an ambiguous Drive once, disabled with its reason', async () => {
    const root = new Object3D(); root.name = 'Cell';
    const owner = new Object3D(); owner.name = 'Robot'; root.add(owner);
    const a = new Object3D(); a.name = 'Pin'; a.userData.realvirtual = { Drive: {} };
    const b = new Object3D(); b.name = 'Pin_1'; b.userData.realvirtual = { Drive: {} }; b.userData._rvOrigName = 'Pin';
    root.add(a, b);
    const nodes = [owner, a, b];
    const viewer = { currentModelRoot: root, registry: {
      forEachNode: (cb: (path: string, node: Object3D) => void) => nodes.forEach(node => cb(`Cell/${node.name}`, node)),
      getNode: (path: string) => nodes.find(node => `Cell/${node.name}` === path) ?? null,
      readStoredRef: () => ({ status: 'unresolved', reason: 'missing' }),
    } } as unknown as RVViewer;
    const onEdit = vi.fn();
    const value = [
      { type: 'ComponentReference', componentType: 'Drive', unresolvedPath: 'MissingAxis', reason: 'missing' },
      { type: 'ComponentReference', componentType: 'Drive', unresolvedPath: 'AmbiguousAxis', reason: 'ambiguous' },
    ];
    const view = () => <ReferencePickerRow fieldName="Axis" value={value}
      target={{ kind: 'component', componentType: 'Drive' }} viewer={viewer} nodePath="Cell/Robot" array ordered onEdit={onEdit} />;
    render(view());
    expect(screen.getByText('MissingAxis')).toBeDefined();
    expect(screen.getByText('AmbiguousAxis')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Axis: add Drive' }));
    await screen.findByRole('listbox');
    const pins = within(screen.getByRole('listbox')).getAllByRole('option', { name: 'Pin' });
    expect(pins).toHaveLength(1); expect(pins[0].getAttribute('aria-disabled')).toBe('true');
    expect(pins[0].getAttribute('title')).toContain('2 siblings share this name');
    fireEvent.click(pins[0]); expect(onEdit).not.toHaveBeenCalled();
    cleanup(); render(view());
    fireEvent.click(screen.getByRole('button', { name: 'Axis: move 2 up' }));
    expect(onEdit).toHaveBeenCalledWith([value[1], value[0]]);
  });
});

// LOP #882: real inspector callback, registry command, addressed op and document undo.
describe('reference drops through the planner command', () => {
  it.each(['project', 'placed', 'nested'] as const)('%s: a scalar drop stores an address and undo restores the old reference', async kind => {
    const type = 'LogicStep_DriveToPosition';
    const previous = ref('#nid-addressed-axis-1');
    const f = await fixture(kind, true, { componentType: type, field: 'drive', value: previous });
    const ui = render(f.view());
    await screen.findByRole('button', { name: 'drive: choose Drive' });
    const zone = ui.container.querySelector('[aria-busy]') as HTMLElement;
    vi.spyOn(document, 'elementFromPoint').mockReturnValue(zone);
    const target = f.registry.getNodeByAddress('nid-addressed-axis-2', f.occurrence)!;
    act(() => {
      armNodeLinkDrag({ sourcePath: f.registry.getPathForNode(target)!, sourceNode: target, purpose: 'reference' }, -100, -100);
      updateNodeLinkDrag(200, 200);
      expect(zone.dataset.rvDropState).toBe('valid');
      expect(endNodeLinkDrag(200, 200)).toBe('dropped');
    });
    await f.settle();
    const expected = ref(`${f.occurrence}#nid-addressed-axis-2`);
    expect(f.owner.userData.realvirtual[type].drive).toEqual(expected);
    expect(f.dispatch).toHaveBeenLastCalledWith('component.setFields', expect.objectContaining({ type }), expect.objectContaining({ origin: 'ui' }));
    expect(f.store.document.ops).toHaveLength(1);
    expect(JSON.stringify(f.store.document.ops)).not.toContain('"path":');
    if (kind !== 'project') {
      const outer = f.registry.getNodeByAddress('outer')!;
      expect(getAssetOverrides(outer)?.byAddress[kind === 'nested' ? `inner#${ROBOT_ID}` : `#${ROBOT_ID}`]?.[type]?.drive).toEqual(expected);
    }
    await act(async () => { await f.store.undo(); });
    expect(f.owner.userData.realvirtual[type].drive).toEqual(previous);
    await act(async () => { await f.store.redo(); });
    expect(f.owner.userData.realvirtual[type].drive).toEqual(expected);
  });

  it('appends to an addressed nested list through the same command and undoes in one step', async () => {
    const f = await fixture('nested', false);
    const previous = structuredClone(f.axis());
    const ui = render(f.view());
    await screen.findByRole('button', { name: 'Axis: add Drive' });
    // Use the outer document's Drive (a distinct occurrence with the same NodeId).
    const decoy = f.registry.getNodeByAddress('nid-addressed-axis-1')!;
    const zone = ui.container.querySelector('[aria-busy]') as HTMLElement;
    vi.spyOn(document, 'elementFromPoint').mockReturnValue(zone);
    act(() => {
      armNodeLinkDrag({ sourcePath: f.registry.getPathForNode(decoy)!, sourceNode: decoy, purpose: 'reference' }, -100, -100);
      updateNodeLinkDrag(200, 200);
      expect(endNodeLinkDrag(200, 200)).toBe('dropped');
    });
    await f.settle();
    const expected = [1, 2, 3, 4, 5, 6].map(id => ref(`outer/inner#nid-addressed-axis-${id}`));
    expect(f.axis()).toEqual([...expected, ref('#nid-addressed-axis-1')]);
    expect(f.store.document.ops).toHaveLength(1);
    await act(async () => { await f.store.undo(); }); expect(f.axis()).toEqual(previous);
  });
});

it('a drop that cannot be addressed uses the picker refusal and writes nothing', async () => {
  const f = await fixture('nested');
  const ui = render(f.view());
  await screen.findByRole('button', { name: 'Axis: add Drive' });
  const runtime = new Object3D(); runtime.name = 'RuntimeDrive';
  runtime.userData.realvirtual = { Drive: {} }; runtime.userData[RV_SYNTHETIC_KEY] = true;
  f.viewer.currentModelRoot!.add(runtime);
  const path = `${f.viewer.currentModelRoot!.name}/RuntimeDrive`;
  f.registry.registerNode(path, runtime);
  const zone = ui.container.querySelector('[aria-busy]') as HTMLElement;
  vi.spyOn(document, 'elementFromPoint').mockReturnValue(zone);
  act(() => {
    armNodeLinkDrag({ sourcePath: path, sourceNode: runtime, purpose: 'reference' }, -100, -100);
    updateNodeLinkDrag(200, 200);
    endNodeLinkDrag(200, 200);
  });
  expect((await screen.findByRole('alert')).textContent).toMatch(/address/i);
  expect(f.edit).not.toHaveBeenCalled(); expect(f.store.document.ops).toHaveLength(0); expect(f.axis()).toEqual([]);
});
