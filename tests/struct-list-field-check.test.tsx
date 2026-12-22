// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StructListRenderer } from '../src/core/hmi/rv-struct-list-field-renderer';
import { Group, Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { getStructItemFields, registerComponentSchema, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { ensureComponentCommandsRegistered, fieldRejection } from '../src/core/hmi/component-commands';
import { ensureQueryCommandsRegistered } from '../src/core/hmi/query-commands';
import { ensureDocumentCommandsRegistered } from '../src/core/hmi/document-commands';
import { ensureSignalAutomapCommandsRegistered } from '../src/core/hmi/signal-automap-commands';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { McpCommandTools, setCommandStepHooks, setGatewayCommandClassesState } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import structure from '../schema/v1/rv-odt.structure.json';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { invalidStored, visibleWhen } from '../src/core/hmi/rv-field-visibility';
import { warmInspectorRuleModules } from './helpers/inspector-rule-setup';

vi.mock('../src/core/engine/rv-ui-meta', async orig => ({
  ...await orig<typeof import('../src/core/engine/rv-ui-meta')>(),
  uiMetaLoaded: () => true,
  uiMetaOf: (t: string, f: string) => t === 'StructString2454' && ['Rows', 'LegacyRows'].includes(f)
    ? { visibleWhen: { field: 'Enabled', eq: true } } : undefined,
}));

const structFields = vi.hoisted(() => ({
  override: undefined as typeof getStructItemFields | undefined,
}));

vi.mock('../src/core/engine/rv-component-registry', async (orig) => {
  const actual = await orig<typeof import('../src/core/engine/rv-component-registry')>();
  return {
    ...actual,
    getStructItemFields: (t: string, f: string) =>
      structFields.override?.(t, f) ?? actual.getStructItemFields(t, f),
  };
});

describe('struct string constraints (9.4)', () => {
  const stringType = 'StructString2454';
  const defs = structure.$defs as unknown as Record<string, unknown>;
  beforeEach(() => {
    defs[stringType] = {
      aliases: { Rows: ['LegacyRows'] },
      properties: {
        Enabled: { type: 'boolean', default: false },
        Rows: { type: 'array', items: { type: 'object', properties: {
          Name: { type: 'string', minLength: 1, default: 'Valid' },
        } } },
      },
    };
    registerComponentSchema(stringType, loadSchemaFromSpec(stringType));
    for (const fieldName of ['Rows', 'LegacyRows']) fieldRendererRegistry.register({
      componentType: stringType, fieldName, component: StructListRenderer,
    });
  });
  afterEach(() => { delete defs[stringType]; });

  it.each(['Rows', 'LegacyRows'])('keeps invalid %s visible in the mounted inspector despite visibility rules', async fieldName => {
    await warmInspectorRuleModules();
    await loadFieldGroups();
    const data = { Enabled: false, [fieldName]: [{ Name: '' }] };
    expect(visibleWhen(stringType, fieldName, data)).toBe(false);
    expect(invalidStored(stringType, fieldName, data)).toBe(true);
    render(<ComponentSection nodePath={path} componentType={stringType} data={data}
      overriddenFields={new Set()} consumedOnly={false} viewer={null} signalStore={null}
      onFieldEdit={vi.fn()} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
    expect(await screen.findByTestId('struct-entry-0')).toBeTruthy();
    expect(screen.getAllByText('Rows[0].Name: Must not be empty').length).toBeGreaterThan(0);
    expect(data[fieldName]).toEqual([{ Name: '' }]);
  });

  it('uses the command text for a rejected string draft', async () => {
    const fields = getStructItemFields(type, 'Panels')!;
    structFields.override = (t, f) => t === type && f === 'Panels'
      ? { ...fields, Caption: { type: 'string', minLength: 1 } } : null;
    const onEdit = vi.fn();
    render(<StructListRenderer value={[{ X: 2, Target: null, Caption: 'Valid' }]}
      componentType={type} fieldName="Panels" nodePath={path} viewer={null} signalStore={null} onEdit={onEdit} />);
    const input = screen.getByLabelText('Panels[0].Caption');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const result = await env.exec({ Panels: [{ X: 2, Target: null, Caption: '' }] });
    expect(screen.getAllByRole('alert').map(alert => alert.textContent)).toContain(result.value.rejected[0].reason);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('uses the canonical command path for a rejected aliased string draft', () => {
    const onEdit = vi.fn();
    const rows = [{ Name: 'Valid' }];
    render(<StructListRenderer value={rows} componentType={stringType} fieldName="LegacyRows"
      nodePath={path} viewer={null} signalStore={null} onEdit={onEdit} />);
    const input = screen.getByLabelText('LegacyRows[0].Name');
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    const reason = fieldRejection(stringType, 'LegacyRows', [{ Name: '' }], { LegacyRows: rows });
    expect(reason).toBe('Rows[0].Name: Must not be empty');
    expect(screen.getByRole('alert').textContent).toBe(reason);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('shows both stored violations read-only and refuses a partial repair without changing storage', async () => {
    const fields = getStructItemFields(type, 'Panels')!;
    structFields.override = (t, f) => t === type && f === 'Panels'
      ? { ...fields, Caption: { type: 'string', minLength: 1 } } : null;
    const rows = [{ X: 2, Target: null, Caption: '' }, { X: 3, Target: null, Caption: '' }];
    env.node.userData.realvirtual[type].Panels = structuredClone(rows);
    render(<StructListRenderer value={rows} componentType={type} fieldName="Panels"
      nodePath={path} viewer={null} signalStore={null} />);
    expect(screen.getByText('Panels[0].Caption: Must not be empty')).toBeTruthy();
    expect(screen.getByText('Panels[1].Caption: Must not be empty')).toBeTruthy();
    expect(screen.getByText('2 entries are invalid. Fix every invalid entry in one write: set the whole list with component.setFields (also via AI).')).toBeTruthy();
    const before = env.doc.getSnapshot().opCount;
    const result = await env.exec({ Panels: [{ ...rows[0], Caption: 'Fixed' }, rows[1]] });
    expect(result.value).toMatchObject({ applied: {}, rejected: [{ field: 'Panels', reason: 'Panels[1].Caption: Must not be empty' }] });
    expect(env.node.userData.realvirtual[type].Panels).toEqual(rows);
    expect(env.doc.getSnapshot().opCount).toBe(before);
  });

  it('preserves Add, Duplicate, Reorder and Remove for a valid list', () => {
    const onEdit = vi.fn();
    const rows = [{ Name: 'First' }, { Name: 'Second' }];
    render(<StructListRenderer value={rows} componentType={stringType} fieldName="Rows"
      nodePath={path} viewer={null} signalStore={null} onEdit={onEdit} />);
    fireEvent.click(screen.getByTestId('struct-add'));
    expect(onEdit).toHaveBeenLastCalledWith([...rows, { Name: 'Valid' }]);
    fireEvent.click(screen.getByTestId('struct-duplicate-0'));
    expect(onEdit).toHaveBeenLastCalledWith([rows[0], rows[0], rows[1]]);
    fireEvent.click(screen.getByTestId('struct-down-0'));
    expect(onEdit).toHaveBeenLastCalledWith([rows[1], rows[0]]);
    fireEvent.click(screen.getByTestId('struct-up-1'));
    expect(onEdit).toHaveBeenLastCalledWith([rows[1], rows[0]]);
    fireEvent.click(screen.getByTestId('struct-remove-0'));
    expect(onEdit).toHaveBeenLastCalledWith([rows[1]]);
    expect(rows).toEqual([{ Name: 'First' }, { Name: 'Second' }]);
  });
});

const type = 'WebStartLayout';
const path = 'Asset/Part';

function fixture() {
  const scene = new Scene();
  const root = new Group(); root.name = 'Asset'; scene.add(root);
  const node = new Object3D(); node.name = 'Part'; root.add(node);
  node.userData.realvirtual = { [type]: { Panels: [{ X: 2, Target: null }] } };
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
  registerComponentSchema(type, loadSchemaFromSpec(type));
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
  structFields.override = undefined;
  cleanup();
  macroRecorder._resetForTest();
  setActiveAssetContext(null);
  env.doc.dispose();
  vi.restoreAllMocks();
});

function editor() {
  const onEdit = vi.fn();
  render(<StructListRenderer value={[{ X: 2, Target: null }]} componentType={type} fieldName="Panels"
    nodePath={path} viewer={null} signalStore={null} onEdit={onEdit} />);
  return { onEdit, input: screen.getByLabelText('Panels[0].X') as HTMLInputElement };
}

describe('struct subfield checks (9.2b)', () => {
  it('rejects a non-finite numeric draft and the corresponding command value', async () => {
    const { input, onEdit } = editor();
    fireEvent.change(input, { target: { value: '1e999' } });
    fireEvent.blur(input);
    expect(onEdit).not.toHaveBeenCalled();
    const result = await env.exec({ Panels: [{ X: '1e999' }] });
    expect(result).toMatchObject({ value: { applied: {}, rejected: [
      { field: 'Panels', reason: 'Panels[0].X: Expected a finite number' },
    ] } });
  });

  it('clamps at the UI boundary while the command refuses the original value', async () => {
    const { input, onEdit } = editor();
    fireEvent.change(input, { target: { value: '-1' } });
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(onEdit).toHaveBeenLastCalledWith([{ X: 0, Target: null }]);
    const result = await env.exec({ Panels: [{ X: -1 }] });
    expect(result).toMatchObject({ value: { rejected: [{ field: 'Panels', reason: 'Panels[0].X: Minimum is 0' }] } });
  });

  it('passes integer metadata through to the shared editor and command validator', async () => {
    // No current struct has an integer number: exercise that descriptor capability
    // without changing production ODT or registering a new model type.
    const fields = getStructItemFields(type, 'Panels')!;
    structFields.override = (t, f) => t === type && f === 'Panels'
      ? { ...fields, X: { ...fields.X, integer: true } }
      : null;
    const { input, onEdit } = editor();
    fireEvent.change(input, { target: { value: '2.5' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('Panels[0].X: Expected an integer');
    const result = await env.exec({ Panels: [{ X: 2.5 }] });
    expect(result).toMatchObject({ value: { rejected: [{ field: 'Panels', reason: 'Panels[0].X: Expected an integer' }] } });
  });

  it('uses the reference picker in the UI and refuses a bare string in the command', async () => {
    const { onEdit } = editor();
    expect(await screen.findByRole('button', { name: 'Panels[0].Target: choose node' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'Panels[0].Target' })).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();
    const result = await env.exec({ Panels: [{ Target: 'Asset/Part' }] });
    expect(result.value.applied).toEqual({});
    expect(result.value.rejected[0].reason).toContain('bare string');
    expect(result.value.rejected[0].reason).toContain('Target');
  });
});
