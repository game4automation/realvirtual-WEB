// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerComponentSchema, loadSchemaFromSpec, getRegisteredSchema } from '../src/core/engine/rv-component-registry';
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

const type = 'CommandFieldsTest';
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

// Real ODT descriptors exercise the same bounds as the inspector. SceneSettings has
// its own writer, so its numeric descriptor is also tested on this fixture type.
beforeEach(() => {
  registerComponentSchema(type, {
    ...loadSchemaFromSpec('PackPattern'),
    ...loadSchemaFromSpec('BlockageBudget'),
    fixedTimeStepHz: loadSchemaFromSpec('SceneSettings').fixedTimeStepHz,
    Speed: { type: 'number', min: 0 }, Enabled: { type: 'boolean' },
    Reference: { type: 'componentRef' }, References: { type: 'componentRefArray' },
    Readonly: { type: 'number', readonly: true },
    Direction: { type: 'enum', enumMap: { LinearX: 0 } },
    Integer: { type: 'number', integer: true },
    NoOptions: { type: 'number', options: [] },
    NumericOptions: { type: 'number', options: [1, 2] },
    Json: { type: 'json' }, NullableJson: { type: 'json', nullable: true },
    JsonReference: { type: 'json', refType: 'ComponentReference' },
    IntegerPair: { type: 'vector2', integer: true },
    PositivePair: { type: 'vector2', exclusiveMin: 0 },
    Text: { type: 'string' }, Pair: { type: 'vector2', min: 0, max: 1 },
  });
});

describe('field write checks', () => {
  it('refuses unknown fields when ODT metadata lookup fails without a runtime schema', () => {
    expect(getRegisteredSchema('ComponentReference')).toBeUndefined();
    expect(fieldRejection('ComponentReference', 'Bogus', 1, {}))
      .toBe('Unknown field "Bogus" on ComponentReference');
    expect(getRegisteredSchema('ComponentReference')).toBeUndefined();
  });

  it('checks LogicStep fields through ODT without registering a runtime schema', () => {
    expect(getRegisteredSchema('LogicStep_DriveTo')).toBeUndefined();
    expect(fieldRejection('LogicStep_DriveTo', 'Destination', 25, {})).toBeNull();
    expect(fieldRejection('LogicStep_DriveTo', 'Relative', 'yes', {})).toBe('Expected boolean');
    expect(getRegisteredSchema('LogicStep_DriveTo')).toBeUndefined();
  });

  it.each([
    ['Integer', -0, null],
    ['Integer', 1e21, null],
    ['NoOptions', 1, 'Allowed values: '],
    ['NoOptions', 0, 'Allowed values: '],
    ['NumericOptions', 1, null],
    ['NumericOptions', '1', 'Expected a finite number'],
    ['NumericOptions', 3, 'Allowed values: 1, 2'],
    ['Json', null, 'Expected a JSON value'],
    ['Json', { arbitrary: ['opaque'] }, null],
    ['NullableJson', null, null],
    ['JsonReference', null, null],
    ['IntegerPair', { x: 0.5, y: 1 }, 'Expected an integer for x'],
    ['IntegerPair', { x: 1, y: 0.5 }, 'Expected an integer for y'],
    ['IntegerPair', { x: -0, y: 1e21 }, null],
    ['PositivePair', { x: 0, y: 1 }, 'Must be greater than 0 for x'],
    ['PositivePair', { x: 1, y: 0 }, 'Must be greater than 0 for y'],
    ['PositivePair', { x: 1, y: 2 }, null],
    ['Columns', 1.5, 'Expected an integer'],
    ['Columns', 0, 'Minimum is 1'],
    ['Columns', 51, 'Maximum is 50'],
    ['fixedTimeStepHz', 75, 'Allowed values: 60, 100, 250, 500, 1000'],
    ['MaxWaitSec', 0, 'Must be greater than 0'],
    ['MaxWaitSec', -1, 'Must be greater than 0'],
    ['MaxWaitSec', null, null],
    ['Columns', null, 'Expected a finite number'],
    ['WarmupSec', 0, null],
    ['MaxWaitSec', 0.5, null],
    ['Columns', 1, null],
    ['Speed', Infinity, 'Expected a finite number'],
    ['Speed', NaN, 'Expected a finite number'],
    ['Speed', '1', 'Expected a finite number'],
    ['Readonly', 1, 'Field "Readonly" is read-only'],
    ['Bogus', 1, `Unknown field "Bogus" on ${type}`],
    ['Reference', 'Asset/Part', 'Expected a ComponentReference object or null'],
    ['Reference', null, null],
    ['Reference', { type: 'ComponentReference', path: 'Asset/Part', componentType: 'Drive' }, null],
    ['References', ['Asset/Part'], 'Expected an array of ComponentReference objects'],
    ['References', [], null],
    ['Enabled', 'true', 'Expected boolean'],
    ['Enabled', null, 'Expected boolean'],
    ['Text', null, 'Expected string'],
    ['Direction', null, 'Expected a schema enum value'],
    ['References', null, 'Expected an array of ComponentReference objects'],
    ['SlotOffset', null, 'Expected a Vector3 object with finite x, y, z'],
    ['Pair', null, 'Expected a Vector2 object with finite x, y'],
    ['Text', 1, 'Expected string'],
    ['Direction', 'bad', 'Expected a schema enum value'],
    ['SlotOffset', { x: 0, y: 1, z: 2 }, null],
    ['SlotOffset', { x: 0, y: 1, z: Infinity }, 'Expected a Vector3 object with finite x, y, z'],
    ['Pair', { x: 0, y: 1 }, null],
    ['Pair', { x: 0 }, 'Expected a Vector2 object with finite x, y'],
    ['Pair', { x: -1, y: 0 }, 'Minimum of x is 0'],
    ['Pair', { x: 0, y: 2 }, 'Maximum of y is 1'],
  ])('%s = %j returns %s', (field, value, reason) => {
    expect(fieldRejection(type, field as string, value, {})).toBe(reason);
  });

  it('uses real ODT metadata, including numbered types and nullable values', () => {
    expect(fieldRejection('PackPattern_1', 'Columns', 1.5, {})).toBe('Expected an integer');
    expect(fieldRejection('BlockageBudget', 'MaxWaitSec', null, {})).toBeNull();
    expect(fieldRejection('BlockageBudget', 'MaxWaitSec', 0, {})).toBe('Must be greater than 0');
  });

  it('uses a runtime string descriptor instead of raw ODT struct items', () => {
    registerComponentSchema('WebStartLayout', { Panels: { type: 'string' } });
    try {
      expect(fieldRejection('WebStartLayout', 'Panels', 'layout', {})).toBeNull();
      expect(fieldRejection('WebStartLayout', 'Panels', [], {})).toBe('Expected string');
    } finally {
      registerComponentSchema('WebStartLayout', loadSchemaFromSpec('WebStartLayout'));
    }
  });

  it('keeps unsupported struct item unions opaque without throwing', () => {
    expect(fieldRejection('ParametricComponent', 'Params', [], {})).toBeNull();
    expect(fieldRejection('ParametricComponent', 'Params', [
      { Name: 'Width', Type: 'number', Default: 10 },
    ], {})).toBeNull();
  });

  it('keeps invalid stored siblings out of the check', () => {
    expect(fieldRejection(type, 'Enabled', true, { Columns: -100 })).toBeNull();
  });

  it('preserves registry response and refusal text, and makes one undo step', async () => {
    const before = env.doc.getSnapshot().opCount;
    const result = await env.exec({ Speed: 20, Enabled: true, Columns: 1.5 });
    expect(result).toMatchObject({ value: {
      path, type, applied: { Speed: 20, Enabled: true },
      rejected: [{ field: 'Columns', reason: fieldRejection(type, 'Columns', 1.5, {}) }],
    } });
    expect(Object.keys(result.value).sort()).toEqual(['applied', 'path', 'rejected', 'type']);
    expect(env.doc.getSnapshot().opCount).toBe(before + 1);
    expect(env.doc.opsSince(before)[0]).toMatchObject({ kind: 'composite', label: 'Set fields' });
    await env.doc.undo();
    expect(env.node.userData.realvirtual[type]).toMatchObject({ Speed: 10, Enabled: false });
    await env.doc.redo();
    expect(env.node.userData.realvirtual[type]).toMatchObject({ Speed: 20, Enabled: true });
  });
});
