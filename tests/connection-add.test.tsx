// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Group, Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { getActiveAssetContext, setActiveAssetContext, type ActiveAssetContext } from '../src/core/editor/active-asset-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { getConnectionSystem } from '../src/core/engine/rv-connection-registry';
import { registerCapabilities } from '../src/core/engine/rv-component-registry';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { CommandRegistry, commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureConnectionCommandsRegistered } from '../src/core/hmi/connection-commands';
import { connectionAddressOfInput, dispatchConnectionFromPaths } from '../src/core/hmi/connection-actions';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { ConnectionsSection } from '../src/core/hmi/rv-connections-section';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import type { SceneStore } from '../src/core/hmi/scene/scene-store';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { connectionForRuntime } from '../src/core/engine/rv-connection-address';
import { MacroRecorder, macroBookOf, macroRecorder, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep, stepDocumentOf } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { ConnectionSystemPlugin } from '../src/plugins/connection-system-plugin';
import type { RvScene } from '../src/core/hmi/scene/rv-scene-types';

let previousStore: SceneStore | null;
let previousAsset: ActiveAssetContext | null;
let viewer: RVViewer;
let nodes: NodeRegistry;
let source: Object3D;
let doc: RvDocument;
let registry: CommandRegistry;
let recorder: MacroRecorder;
let sceneListeners: Set<() => void>;

beforeEach(() => {
  previousStore = getSceneStore();
  previousAsset = getActiveAssetContext(); setActiveAssetContext(null);
  getConnectionSystem().clearModel();
  const root = new Group();
  nodes = new NodeRegistry();
  source = new Object3D(); source.name = 'Source';
  const target = new Object3D(); target.name = 'Target';
  root.add(source, target);
  for (const [node, id] of [[source, 'source'], [target, 'target']] as const) {
    setNodeId(node, id);
    nodes.registerNode(node.name, node);
    nodes.registerNodeId(node);
  }
  viewer = {
    registry: nodes, currentModelRoot: root, modes: { activeMode: 'planner' },
    selectionManager: { getSnapshot: () => ({ selectedPaths: ['Source'] }) },
    getPlugin: () => undefined, on: () => () => {}, emit: vi.fn(),
    signalStore: null, drives: [], transportManager: null,
  } as unknown as RVViewer;
  doc = new RvDocument({ id: 'connection-document', name: 'Connections', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
  sceneListeners = new Set();
  setSceneStore({
    document: doc, acceptsOps: true, applyOp: doc.applyOp.bind(doc),
    subscribe: (listener: () => void) => { sceneListeners.add(listener); return () => sceneListeners.delete(listener); },
  } as unknown as SceneStore);
  registry = new CommandRegistry();
  ensureConnectionCommandsRegistered(registry);
  recorder = new MacroRecorder();
});

afterEach(async () => {
  recorder.stop();
  macroRecorder.stop();
  cleanup();
  // The menu's lazy dialog owns a small React root, released after its close.
  await new Promise(resolve => setTimeout(resolve, 0));
  getConnectionSystem().clearModel();
  setSceneStore(previousStore!);
  setActiveAssetContext(previousAsset);
});

describe('connection.add', () => {
  it('adds one addressed op, publishes a live edge, and undoes/redoes in one step', async () => {
    expect(await registry.execute('connection.add', { source: '#source', target: '#target' }, { origin: 'mcp', viewer })).toMatchObject({ ok: true });
    expect(doc.opCount).toBe(1);
    expect(materialise(doc.ops).connections[0]).toMatchObject({ source: '#source', target: '#target', type: 'StopOnExit', config: { ProcessTime: 0 } });
    expect(getConnectionSystem().outOf('Source')).toHaveLength(1);
    await doc.undo();
    expect(doc.opCount).toBe(0);
    expect(getConnectionSystem().all()).toHaveLength(0);
    await doc.redo();
    expect(getConnectionSystem().into('Target')).toHaveLength(1);
  });

  it.each([
    [{ source: 'Source', target: '#target' }, 'source must be a node address'],
    [{ source: '#source', target: 'Target' }, 'target must be a node address'],
    [{ source: '#source', target: '#missing' }, 'target node is unavailable: #missing'],
    [{ source: '#source', target: '#source' }, 'A connection needs two different nodes'],
    [{ source: '#source', target: '#target', type: 'Unknown' }, 'Unknown connection type: Unknown'],
    [{ source: '#source', target: '#target', configJson: '[]' }, 'configJson must be a JSON object'],
  ])('refuses %j with the same reason for UI and MCP, without history', async (args, reason) => {
    await registry.preload(['connection.add']);
    expect(registry.enabled('connection.add', args, viewer)).toEqual({ reason });
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await registry.execute('connection.add', args, { origin, viewer })).toMatchObject({ ok: false, reason });
    }
    expect(doc.opCount).toBe(0);
    expect(getConnectionSystem().all()).toHaveLength(0);
  });

  it('resolves typed paths once at the UI boundary and dispatches the same command', async () => {
    const events: string[] = [];
    const off = commandRegistry.onExecuted(event => events.push(event.id));
    try {
      expect(connectionAddressOfInput(viewer, 'Source')).toBe('#source');
      expect(connectionAddressOfInput(viewer, 'Missing')).toBe('');
      expect(await dispatchConnectionFromPaths(viewer, 'Source', 'Target', 'StopOnExit')).toMatchObject({ ok: true });
      expect(events).toEqual(['connection.add']);
      expect(materialise(doc.ops).connections[0].source).toBe('#source');
    } finally { off(); }
  });

  it('records explicit endpoints and defaults and replays after selection and display names change', async () => {
    expect(stepDocumentOf(registry.captureContext(viewer))).toBe(doc);
    const book = macroBookOf(doc);
    recorder.start(doc, book, 'connect', { name: 'Connections' });
    const result = await runCommandStep({
      command: 'connection.add', args: { source: ' #source ', target: '#target' },
      registry, recorder, viewer,
    });
    expect(result.recorded).toBe(true);
    expect(result.outcome.status).toBe('ok');
    recorder.stop();
    const line = book.macros.get('connect')!.steps[0] as RvMacroCommandStep;
    expect(line.args).toEqual({ source: '#source', target: '#target', type: 'StopOnExit', configJson: '{"ProcessTime":0}' });
    await doc.undo();
    source.name = 'Renamed';
    nodes.unregisterNode('Source', source);
    nodes.registerNode('Renamed', source);
    nodes.registerNodeId(source);
    Object.defineProperty(viewer, 'selectionManager', { value: { getSnapshot: () => ({ selectedPaths: ['Target'] }) } });
    const replay = await runCommandStep({ command: line.command, args: line.args, registry, recorder, viewer, record: false });
    expect(replay.outcome.status).toBe('ok');
    expect(getConnectionSystem().outOf('Renamed')).toHaveLength(1);
    expect(connectionForRuntime(materialise(doc.ops).connections[0], nodes).source).toBe('Renamed');
  });

  it('distinguishes occurrences of a shared node id and preserves missing addresses', async () => {
    const other = new Object3D(); other.name = 'OtherTarget'; setNodeId(other, 'target');
    viewer.currentModelRoot!.add(other);
    nodes.registerNode('OtherTarget', other); nodes.registerNodeId(other, 'placement-b');
    expect(await registry.execute('connection.add', { source: '#source', target: 'placement-b#target' }, { origin: 'mcp', viewer })).toMatchObject({ ok: true });
    expect(getConnectionSystem().into('OtherTarget')).toHaveLength(1);
    expect(getConnectionSystem().into('Target')).toHaveLength(0);
    expect(connectionForRuntime({ id: 'pending', source: '#source', target: 'placement-c#target', type: 'StopOnExit' }, nodes).target).toBe('placement-c#target');
  });

  it('waits for the op and propagates a rejected write instead of reporting success', async () => {
    const store = getSceneStore()!;
    const apply = vi.fn().mockRejectedValue(new Error('Document is locked'));
    setSceneStore({ ...store, applyOp: apply } as unknown as SceneStore);
    const result = await registry.execute('connection.add', { source: '#source', target: '#target' }, { origin: 'mcp', viewer });
    expect(result).toMatchObject({ ok: false, reason: 'Document is locked' });
    expect(apply).toHaveBeenCalledOnce();
    expect(doc.opCount).toBe(0);
  });

  it('refuses when no document is open', async () => {
    // Exercise the absent-store runtime state through the non-null setter API.
    setSceneStore(null as unknown as SceneStore);
    expect(await registry.execute('connection.add', { source: '#source', target: '#target' }, { origin: 'mcp', viewer }))
      .toMatchObject({ ok: false, reason: 'No document is open' });
    expect(doc.opCount).toBe(0);
  });

  it('refuses a busy scene and an editor that does not share its history', async () => {
    const store = getSceneStore()!;
    const args = { source: '#source', target: '#target' };
    setSceneStore({ ...store, acceptsOps: false } as unknown as SceneStore);
    expect(await registry.execute('connection.add', args, { origin: 'mcp', viewer })).toMatchObject({ ok: false, reason: 'The document is busy' });
    setSceneStore(store);
    Object.assign(viewer.modes!, { activeMode: 'editor' });
    expect(await registry.execute('connection.add', args, { origin: 'ui', viewer })).toMatchObject({ ok: false, reason: 'The active document cannot accept scene connection edits' });
    expect(doc.opCount).toBe(0);
  });

  it('uses the public macro tools on a scene and interrupts when that scene is replaced', async () => {
    const tools = new McpMacroTools(() => viewer);
    expect(JSON.parse(await tools.webMacroRecordStart('scene-connection'))).toMatchObject({ recording: 'scene-connection' });
    const result = await runCommandStep({ command: 'connection.add', args: { source: '#source', target: '#target' }, viewer });
    expect(result.recorded).toBe(true);
    expect(JSON.parse(await tools.webMacroRecordStop())).toMatchObject({ steps: 1 });
    const line = macroBookOf(doc).macros.get('scene-connection')!.steps[0] as RvMacroCommandStep;
    expect(line.args).toEqual({ source: '#source', target: '#target', type: 'StopOnExit', configJson: '{"ProcessTime":0}' });
    await tools.webMacroRecordStart('replace-scene');
    Object.defineProperty(viewer, 'currentModelRoot', { value: new Group(), configurable: true });
    for (const listener of sceneListeners) listener();
    expect(macroRecorder.active).toBeNull();
    expect(macroRecorder.lastInterruption?.interruption.reason).toBe('document-changed');
    expect(sceneListeners.size).toBe(0);
  });

  it('interrupts recording when the scene document changes while the model root stays', async () => {
    const tools = new McpMacroTools(() => viewer);
    expect(JSON.parse(await tools.webMacroRecordStart('replace-document'))).toMatchObject({ recording: 'replace-document' });
    const replacement = new RvDocument({ id: 'replacement', name: 'Replacement', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
    const store = getSceneStore()!;
    setSceneStore({ ...store, document: replacement } as unknown as SceneStore);
    for (const listener of sceneListeners) listener();
    expect(macroRecorder.active).toBeNull();
    expect(macroRecorder.lastInterruption?.interruption.reason).toBe('document-changed');
    expect(sceneListeners.size).toBe(0);
  });

  it('resolves addressed edit ops when the connection plugin restores a scene', () => {
    const handlers = new Map<string, (event: unknown) => void>();
    Object.defineProperty(viewer, 'on', { value: (name: string, handler: (event: unknown) => void) => {
      handlers.set(name, handler); return () => { handlers.delete(name); };
    } });
    const plugin = new ConnectionSystemPlugin();
    plugin.init(viewer);
    try {
      const scene = { edits: { ops: [{
        id: 'loaded-op', ts: 1, schemaV: 1, kind: 'addConnection',
        connection: { id: 'loaded-edge', source: '#source', target: '#target', type: 'StopOnExit' },
      }] } } as unknown as RvScene;
      handlers.get('scene-loaded')!({ scene });
      expect(getConnectionSystem().outOf('Source')[0]).toMatchObject({ id: 'loaded-edge', target: 'Target' });
    } finally { plugin.dispose(); }
  });
});

describe('Add connection component menu', () => {
  function section(type: string) {
    source.userData.realvirtual = { [type]: {} };
    return render(<ComponentSection viewer={viewer} signalStore={null} nodePath="Source" componentType={type}
      data={{}} overriddenFields={new Set()} consumedOnly onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} />);
  }

  it('adds from the end of the Connections section, not from the component menu (plan-2701 R-ADD), and undoes in one step', async () => {
    registerCapabilities('ConnectionMenuUser', { usesConnections: true });
    section('ConnectionMenuUser_1');
    // The section ⋮ is component management only: no "Add connection..." entry, so no ⋮ at all here.
    expect(screen.queryByRole('button', { name: 'ConnectionMenuUser_1 actions' })).toBeNull();
    cleanup();
    source.userData.realvirtual = { ConnectionMenuUser_1: {} };
    render(<ConnectionsSection viewer={viewer} nodePath="Source" />);
    const add = screen.getByRole('button', { name: 'Add connection…' });
    expect(add.hasAttribute('data-rv-add-action')).toBe(true);
    fireEvent.click(add);
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: 'Target' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(getConnectionSystem().outOf('Source')).toHaveLength(1));
    expect(doc.opCount).toBe(1);
    await act(() => doc.undo());
    expect(getConnectionSystem().all()).toHaveLength(0);
  });

  it('shows the Connections section (and its add) for a plain component once it has edges', () => {
    source.userData.realvirtual = { ConnectionMenuPlain: {} };
    const view = render(<ConnectionsSection viewer={viewer} nodePath="Source" />);
    expect(screen.queryByRole('button', { name: 'Add connection…' })).toBeNull();
    getConnectionSystem().addConnection({ id: 'existing', source: 'Source', target: 'Target', type: 'StopOnExit' });
    view.rerender(<ConnectionsSection viewer={viewer} nodePath="Source" />);
    expect(screen.getByRole('button', { name: 'Add connection…' })).toBeTruthy();
  });

  it('discards the inline draft of node A when node B is selected (plan-2701 review fix 1)', async () => {
    registerCapabilities('ConnectionDraftUser', { usesConnections: true });
    source.userData.realvirtual = { ConnectionDraftUser: {} };
    nodes.getNode('Target')!.userData.realvirtual = { ConnectionDraftUser: {} };
    const view = render(<ConnectionsSection viewer={viewer} nodePath="Source" />);
    fireEvent.click(screen.getByRole('button', { name: 'Add connection…' }));
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: 'Target' } });
    view.rerender(<ConnectionsSection viewer={viewer} nodePath="Target" />);
    // B shows its own closed add; no confirm button can apply A's draft here.
    expect(screen.queryByRole('button', { name: 'Create connection' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add connection…' }));
    expect((screen.getByLabelText('Target') as HTMLInputElement).value).toBe('');
    expect((screen.getByRole('button', { name: 'Create connection' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await act(async () => { await Promise.resolve(); });
    expect(doc.opCount).toBe(0);
    expect(getConnectionSystem().all()).toHaveLength(0);
  });

  it('discards the inline draft when the document changes on the same node (plan-2701 review fix 1)', () => {
    registerCapabilities('ConnectionDraftDocUser', { usesConnections: true });
    source.userData.realvirtual = { ConnectionDraftDocUser: {} };
    const view = render(<ConnectionsSection viewer={viewer} nodePath="Source" />);
    fireEvent.click(screen.getByRole('button', { name: 'Add connection…' }));
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: 'Target' } });
    const other = new RvDocument({ id: 'other-document', name: 'Other', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
    setSceneStore({
      document: other, acceptsOps: true, applyOp: other.applyOp.bind(other),
      subscribe: () => () => {},
    } as unknown as SceneStore);
    view.rerender(<ConnectionsSection viewer={viewer} nodePath="Source" />);
    expect(screen.queryByRole('button', { name: 'Create connection' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Add connection…' })).toBeTruthy();
  });

  it('routes the existing Connections form through the addressed command', async () => {
    registerCapabilities('ConnectionFormUser', { usesConnections: true });
    source.userData.realvirtual = { ConnectionFormUser: {} };
    render(<ConnectionsSection viewer={viewer} nodePath="Source" />);
    fireEvent.click(screen.getByRole('button', { name: 'Add connection…' }));
    fireEvent.change(screen.getByLabelText('Target'), { target: { value: 'Target' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create connection' }));
    await waitFor(() => expect(doc.opCount).toBe(1));
    expect(materialise(doc.ops).connections[0]).toMatchObject({ source: '#source', target: '#target' });
  });
});
