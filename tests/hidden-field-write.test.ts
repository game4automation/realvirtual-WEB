// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { fieldRejection, ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { ensureQueryCommandsRegistered } from '../src/core/hmi/query-commands';
import { ensureDocumentCommandsRegistered } from '../src/core/hmi/document-commands';
import { ensureSignalAutomapCommandsRegistered } from '../src/core/hmi/signal-automap-commands';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { McpCommandTools, setCommandStepHooks, setGatewayCommandClassesState } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';

import { createElement } from 'react';
import { render, cleanup, waitFor } from '@testing-library/react';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { ensureUiMeta, registerUiMeta } from '../src/core/engine/rv-ui-meta';

const type = 'HiddenFieldsTest';
const path = 'Asset/Part';

function fixture() {
  const scene = new Scene();
  const root = new Group(); root.name = 'Asset'; scene.add(root);
  const node = new Object3D(); node.name = 'Part'; root.add(node);
  node.userData.realvirtual = { [type]: { Speed: 10, Enabled: false, Reference: null, Forward: null } };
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
  registerComponentSchema(type, {
    Speed: { type: 'number', min: 0 }, Enabled: { type: 'boolean' },
    Reference: { type: 'componentRef' }, Forward: { type: 'componentRef', signal: 'PLCOutputBool' },
    Readonly: { type: 'number', readonly: true }, Direction: { type: 'enum', enumMap: { LinearX: 0, LinearY: 1 } },
  });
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


it('validates hidden writes normally and renders no stored-value error for a hidden valid field', async () => {
  await ensureUiMeta();
  registerUiMeta(type, { fields: { Speed: { visibleWhen: { field: 'Enabled', eq: true } } } });
  const result = await env.exec({ Speed: 20 });
  expect(result).toMatchObject({ value: { applied: { Speed: 20 } } });
  const rejected = await env.exec({ Speed: -1 });
  expect(rejected).toMatchObject({ value: { rejected: [{ field: 'Speed', reason: fieldRejection(type, 'Speed', -1, {}) }] } });
  const view = render(createElement(ComponentSection, {
    nodePath: path, componentType: type, data: { Speed: 20, Enabled: false },
    overriddenFields: new Set<string>(), consumedOnly: true, viewer: null, signalStore: null,
    onFieldEdit() {}, onFieldReset() {}, onResetComponent() {},
  }));
  try {
    await waitFor(() => expect(view.container.querySelector('[data-field="Speed"]')).toBeNull());
    expect(view.container.querySelector('[role="alert"]')).toBeNull();
  } finally { cleanup(); }
});
