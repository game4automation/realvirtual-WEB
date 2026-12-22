// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerComponentSchema, loadSchemaFromSpec, getRegisteredSchema, registerFieldCandidateCheck, registerInstanceFieldResolver, getRawOdtDef } from '../src/core/engine/rv-component-registry';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { invalidStored } from '../src/core/hmi/rv-field-visibility';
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

const type = 'StringConstraintWriteTest';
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


beforeEach(() => {
  registerComponentSchema(type, {
    Text: { type: 'string', minLength: 2, maxLength: 4, pattern: '^[A-Z]+$', patternHint: 'Uppercase only', aliases: ['LegacyText'] },
    Nullable: { type: 'string', nullable: true, minLength: 1 },
    Enabled: { type: 'boolean' },
  });
});

it.each([
  ['', 'Minimum length is 2'], ['ABCDE', 'Maximum length is 4'],
  ['ab', 'Uppercase only'], [12, 'Expected string'],
])('rejects %j through component.setFields with the shared text', async (value, reason) => {
  const before = env.doc.getSnapshot().opCount;
  expect(await env.exec({ Text: value })).toMatchObject({ value: {
    applied: {}, rejected: [{ field: 'Text', reason }],
  } });
  expect(env.doc.getSnapshot().opCount).toBe(before);
});

it('accepts a valid string and nullable null', async () => {
  expect(await env.exec({ Text: 'AB', Nullable: null })).toMatchObject({ value: {
    applied: { Text: 'AB', Nullable: null }, rejected: [],
  } });
});

it('allows another field despite a stored string violation', async () => {
  env.node.userData.realvirtual[type].Text = '';
  expect(await env.exec({ Enabled: true })).toMatchObject({ value: { applied: { Enabled: true }, rejected: [] } });
  expect(env.node.userData.realvirtual[type].Text).toBe('');
});

it('checks alias writes and a candidate check returning an empty map', async () => {
  const remove = registerFieldCandidateCheck(type, () => ({}));
  try {
    expect(await env.exec({ LegacyText: 'ab' })).toMatchObject({ value: {
      applied: {}, rejected: [{ field: 'LegacyText', reason: 'Uppercase only' }],
    } });
    expect(await env.exec({ Text: 'AB' })).toMatchObject({ value: { applied: { Text: 'AB' }, rejected: [] } });
  } finally { remove(); }
});

it('checks an instance resolver descriptor', async () => {
  registerInstanceFieldResolver(type, name => name === 'Dynamic' ? { type: 'string', minLength: 1 } : undefined);
  try {
    expect(await env.exec({ Dynamic: '' })).toMatchObject({ value: {
      applied: {}, rejected: [{ field: 'Dynamic', reason: 'Must not be empty' }],
    } });
    expect(await env.exec({ Dynamic: 'ok' })).toMatchObject({ value: { applied: { Dynamic: 'ok' }, rejected: [] } });
  } finally { registerInstanceFieldResolver(type, null); }
});

it('checks ODT lists without runtime registration and keeps invalid stored lists visible', () => {
  const reason = 'Fields[0].Name: Starts with a letter or underscore, then letters, digits or underscores';
  const old = [{ Name: '1bad' }, { Name: 'valid' }];
  expect(getRegisteredSchema('MUData')).toBeUndefined();
  expect(fieldRejection('MUData', 'Fields', old, {})).toBe(reason);
  expect(invalidStored('MUData', 'Fields', { Fields: old })).toBe(true);
  expect(fieldRejection('MUData', 'Fields', [{ Name: 'fixed' }, { Name: 'valid' }], {})).toBeNull();
});

it.each([false, true])('refuses empty Materials strings through component.setFields (unmappable sibling: %s)', async unmappableSibling => {
  const fields = getRawOdtDef('ParametricComponent')!.properties!.Materials.items!.properties!;
  const previous = fields.__UnmappableSibling;
  if (unmappableSibling) fields.__UnmappableSibling = { type: ['number', 'boolean', 'string'] };
  registerComponentSchema('ParametricComponent', loadSchemaFromSpec('ParametricComponent'));
  env.node.userData.realvirtual.ParametricComponent = { Materials: [{ Name: 'Valid', ContentHash: 'hash' }] };
  const before = env.doc.getSnapshot().opCount;
  try {
    for (const field of ['Name', 'ContentHash']) {
      const rows = [{ Name: 'Valid', ContentHash: 'hash', [field]: '' }];
      const result = JSON.parse(await new McpCommandTools(() => env.viewer).webExecute(
        'component.setFields', JSON.stringify({ path, type: 'ParametricComponent', props: JSON.stringify({ Materials: rows }) }),
      ));
      expect(result).toMatchObject({ value: {
        applied: {}, rejected: [{ field: 'Materials', reason: `Materials[0].${field}: Must not be empty` }],
      } });
    }
    expect(env.doc.getSnapshot().opCount).toBe(before);
    expect(env.node.userData.realvirtual.ParametricComponent.Materials).toEqual([{ Name: 'Valid', ContentHash: 'hash' }]);
  } finally {
    if (previous === undefined) delete fields.__UnmappableSibling;
    else fields.__UnmappableSibling = previous;
  }
});

it('rejects an edit to another list entry and accepts a complete repair, including an alias', async () => {
  const def = getRawOdtDef('MUData')!;
  const writable = def as { aliases?: Record<string, string[]> };
  const aliases = writable.aliases;
  writable.aliases = { ...aliases, Fields: ['LegacyFields'] };
  registerComponentSchema('MUData', loadSchemaFromSpec('MUData'));
  env.node.userData.realvirtual.MUData = { Fields: [{ Name: '1bad' }, { Name: '2bad' }] };
  const write = async (field: string, value: unknown) => JSON.parse(await new McpCommandTools(() => env.viewer).webExecute(
    'component.setFields', JSON.stringify({ path, type: 'MUData', props: JSON.stringify({ [field]: value }) }),
  ));
  try {
    expect(invalidStored('MUData', 'LegacyFields', { LegacyFields: [{ Name: '1bad' }] })).toBe(true);
    expect(await write('LegacyFields', [{ Name: '1bad' }, { Name: 'fixed' }])).toMatchObject({ value: {
      applied: {}, rejected: [{ field: 'LegacyFields', reason: 'Fields[0].Name: Starts with a letter or underscore, then letters, digits or underscores' }],
    } });
    expect(env.node.userData.realvirtual.MUData.Fields).toEqual([{ Name: '1bad' }, { Name: '2bad' }]);
    expect(await write('Fields', [{ Name: 'fixed' }, { Name: 'also_fixed' }])).toMatchObject({ value: {
      applied: { Fields: [{ Name: 'fixed' }, { Name: 'also_fixed' }] }, rejected: [],
    } });
  } finally { writable.aliases = aliases; }
});
