// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { getRegisteredSchema } from '../src/core/engine/rv-component-registry';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { ensureQueryCommandsRegistered } from '../src/core/hmi/query-commands';
import { ensureDocumentCommandsRegistered } from '../src/core/hmi/document-commands';
import { ensureSignalAutomapCommandsRegistered } from '../src/core/hmi/signal-automap-commands';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { McpCommandTools, setCommandStepHooks, setGatewayCommandClassesState } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';

import { referenceTargetOf } from '../src/core/hmi/rv-reference-field';

const type = 'LogicStep_DriveTo';
const path = 'Asset/Part';

function fixture() {
  const scene = new Scene();
  const root = new Group(); root.name = 'Asset'; scene.add(root);
  const node = new Object3D(); node.name = 'Part'; root.add(node);
  node.userData.realvirtual = { [type]: { Destination: 10, Relative: false } };
  const registry = new NodeRegistry();
  root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const overlay = new RvExtrasEditorPlugin();
  const viewer = {
    scene, registry, currentModelRoot: root, signalStore: null, transportManager: null,
    modes: { activeMode: 'editor' },
    getPlugin: (id: string) => id === 'rv-extras-editor' ? overlay : undefined,
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }), selectPaths() {}, clear() {} },
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {},
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {},
  } as unknown as RVViewer;
  // Use the real overlay writer without mounting its UI/event subscriptions.
  (overlay as unknown as { _viewer: RVViewer })._viewer = viewer;
  const doc = scratchAssetDocument(viewer);
  setActiveAssetContext({ viewer, doc });
  const tools = new McpCommandTools(() => viewer);
  const exec = async (fields: Record<string, unknown>) => JSON.parse(await tools.webExecute(
    'component.setFields', JSON.stringify({ path, type, props: JSON.stringify(fields) }),
  ));
  return { viewer, node, overlay, doc, exec };
}

let env: ReturnType<typeof fixture>;
beforeEach(async () => {
  await __clearDraftStoresForTests();
  ensureComponentCommandsRegistered();
  ensureQueryCommandsRegistered();
  ensureDocumentCommandsRegistered();
  ensureSignalAutomapCommandsRegistered();
  ensureEditorCommandsRegistered();
  setCommandStepHooks(null);
  setGatewayCommandClassesState('none');
  env = fixture();
});
afterEach(() => {
  macroRecorder._resetForTest();
  setActiveAssetContext(null);
  env.doc.dispose();
  vi.restoreAllMocks();
});

describe('LogicStep ODT write fallback (9.2c)', () => {
  it('resolves the Drive picker without registering a runtime schema', () => {
    expect(getRegisteredSchema(type)).toBeUndefined();
    expect(referenceTargetOf(type, 'drive')).toEqual({ kind: 'component', componentType: 'Drive' });
    expect(getRegisteredSchema(type)).toBeUndefined();
  });

  it('writes and refuses by metadata without registering a runtime schema', async () => {
    expect(getRegisteredSchema(type)).toBeUndefined();
    const result = await env.exec({ Destination: 25, Relative: 'yes' });
    expect(result).toMatchObject({ value: { applied: { Destination: 25 },
      rejected: [{ field: 'Relative', reason: 'Expected boolean' }] } });
    expect(env.node.userData.realvirtual[type]).toEqual({ Destination: 25, Relative: false });
    expect(getRegisteredSchema(type)).toBeUndefined();
    await env.doc.undo();
    expect(env.node.userData.realvirtual[type].Destination).toBe(10);
    expect(getRegisteredSchema(type)).toBeUndefined();
  });
});
