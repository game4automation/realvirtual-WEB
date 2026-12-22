// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { Object3D } from 'three';
import MUDataJsonField, { structuredApplyQueueCount } from '../src/core/hmi/rv-mu-data-json-fields';
import { registerMUDataFieldRenderers } from '../src/core/hmi/rv-mu-data-field-renderers';
import { fieldRendererRegistry, type FieldRendererProps } from '../src/core/hmi/rv-field-renderer-registry';
import { getActiveEditTarget, setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { JSON_EDITOR_LS_KEY } from '../src/core/engine/rv-dev-load-flags';
import { startLayoutFixture } from './helpers/start-layout-fixture';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { muDataJsonIssues, muDataPathSuggestions } from '../src/core/hmi/mu-data-json-context';
import { hasJsonDraft, jsonDocumentId, jsonFieldUri, resetJsonFieldRegistryForTest } from '../src/core/hmi/json-editor/rv-json-field-context';
import { structuredDraftCount, structuredDraftEntryCount } from '../src/core/hmi/json-editor/RvStructuredField';
import { MUDataStructListRenderer } from '../src/core/hmi/rv-struct-list-field-renderer';
import { canonicalMuDataText } from '../src/core/engine/rv-mu-data-doc-types';
import { loadMuDataDocumentConfig } from '../src/core/engine/rv-mu-data-doc-store';
import { loadJsonMonaco } from '../src/core/hmi/json-editor/rv-json-monaco-loader';

import { PropertyInspector } from '../src/core/hmi/rv-property-inspector';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { getActiveAssetContext, setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { preloadWindowCommandsForTests } from './helpers/window-commands';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';

// "Expand editor" and the expand window's X are views of `ui.panel.toggle/close {panelId:'json-editor'}`
// (plan-2578 P4): loaded ahead, a click acts in its own tick instead of after a cold command load.
beforeAll(async () => { await preloadWindowCommandsForTests(); });

const device = vi.hoisted(() => ({ touch: false }));
vi.mock('../src/hooks/use-mobile-layout', async original => ({
  ...await original<typeof import('../src/hooks/use-mobile-layout')>(), useTouchDevice: () => device.touch,
}));
const loader = vi.hoisted(() => ({ fail: false, calls: 0 }));
vi.mock('../src/core/hmi/json-editor/rv-json-monaco-loader', async original => {
  const module = await original<typeof import('../src/core/hmi/json-editor/rv-json-monaco-loader')>();
  return { ...module, loadJsonMonaco: async () => {
    loader.calls++;
    if (loader.fail) throw new Error('Editor chunk unavailable');
    return module.loadJsonMonaco();
  } };
});

let previousFlag: string | null;
beforeEach(() => {
  previousFlag = localStorage.getItem(JSON_EDITOR_LS_KEY);
  localStorage.setItem(JSON_EDITOR_LS_KEY, '0');
  loader.calls = 0; loader.fail = false; device.touch = false;
  setActiveEditTarget({ available: true, documentKey: {}, withTransaction: async (_label, fn) => { await fn(); } } as EditTarget);
});
afterEach(() => {
  cleanup(); setActiveEditTarget(null); resetJsonFieldRegistryForTest(); vi.restoreAllMocks();
  if (previousFlag === null) localStorage.removeItem(JSON_EDITOR_LS_KEY);
  else localStorage.setItem(JSON_EDITOR_LS_KEY, previousFlag);
});

function mount(initial = '{"name":"A","count":1,"ok":false,"order":{"id":"x"}}', extra: Partial<FieldRendererProps> = {}) {
  const writes = vi.fn();
  const nodes = new Map<string, Object3D>();
  const addresses = new WeakMap<Object3D, string>();
  const listeners = new Map<string, Set<() => void>>();
  const replaceNode = (path: string, address?: string) => {
    const node = new Object3D();
    node.userData.realvirtual = { MUData: {}, MUData_2: {} };
    nodes.set(path, node); addresses.set(node, address ?? `#${node.uuid}`);
    return node;
  };
  const viewer = { documentOpenId: 1, registry: {
    getNode: (path: string) => nodes.get(path) ?? replaceNode(path),
    getAddressForNode: (node: Object3D) => addresses.get(node) ?? null,
  }, on: (event: string, listener: () => void) => {
    let entries = listeners.get(event);
    if (!entries) { entries = new Set(); listeners.set(event, entries); }
    entries.add(listener); return () => { entries.delete(listener); };
  } } as unknown as NonNullable<FieldRendererProps['viewer']>;
  let props: FieldRendererProps = { value: initial, fieldName: 'Data', componentType: 'MUData', nodePath: 'Cell/Part',
    viewer, signalStore: null, data: { Data: initial }, onEdit: value => writes(value), ...extra };
  const view = render(<MUDataJsonField {...props} />);
  const update = (next: Partial<FieldRendererProps>) => { props = { ...props, ...next }; view.rerender(<MUDataJsonField {...props} />); };
  return { ...view, writes, update, replaceNode, nodes, viewer, emit: (event: string) => {
    for (const listener of listeners.get(event) ?? []) listener();
  } };
}
const input = (name: string) => screen.getByRole('textbox', { name }) as HTMLInputElement;
const change = (name: string, value: string) => fireEvent.change(input(name), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('edits the same Data through scalar fields and JSON; nested values stay read-only summaries', () => {
  const f = mount();
  expect(screen.getByText('{1 keys} — Edit in JSON view')).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Data.order.id' })).toBeNull();
  change('Data.name', 'B');
  fireEvent.click(screen.getByRole('checkbox', { name: 'Data.ok' }));
  change('Data.count', '2'); click('JSON');
  expect(JSON.parse(input('Data (JSON)').value)).toEqual({ name: 'B', count: 2, ok: true, order: { id: 'x' } });
  expect(f.writes).not.toHaveBeenCalled();
  change('Data (JSON)', '{"name":"C","count":3}'); click('Fields');
  expect(input('Data.name').value).toBe('C'); expect(input('Data.count').value).toBe('3');
  click('Apply Data'); expect(f.writes).toHaveBeenCalledExactlyOnceWith('{"name":"C","count":3}');
});

it('blocks syntax errors and every document bound at the input, keeping the exact draft across view switches', () => {
  const f = mount(); click('JSON');
  const tooDeep: Record<string, unknown> = {}; let child = tooDeep;
  for (let i = 0; i < 9; i++) { const next = {}; child.a = next; child = next; }
  const drafts = ['{"name":', JSON.stringify({ text: 'x'.repeat(257) }), JSON.stringify({ list: Array(257).fill(0) }),
    JSON.stringify(tooDeep), JSON.stringify(Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`key${i}`, 'x'.repeat(200)])))];
  for (const draft of drafts) {
    change('Data (JSON)', draft);
    expect((screen.getByRole('button', { name: 'Apply Data' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
    click('Fields'); click('JSON'); expect(input('Data (JSON)').value).toBe(draft);
    click('Apply Data'); expect(f.writes).not.toHaveBeenCalled();
  }
});

it('keeps incomplete numeric drafts alongside edits to other fields and allows adding and removing values', () => {
  const f = mount('{"count":1,"name":"A"}');
  change('Data.count', '-'); change('Data.name', 'draft'); click('JSON');
  expect(input('Data (JSON)').value).toBe('{"count":-,"name":"draft"}');
  expect((screen.getByRole('button', { name: 'Apply Data' }) as HTMLButtonElement).disabled).toBe(true);
  change('Data (JSON)', '{"count":2,"name":"draft"}'); click('Fields');
  change('New value name', 'added'); click('Add value');
  expect(input('Data.added').value).toBe('');
  click('Remove name'); expect(document.activeElement).toBe(input('New value name'));
  click('Apply Data'); expect(JSON.parse(f.writes.mock.calls[0][0])).toEqual({ count: 2, added: '' });
});

it('ignores an old Schema while preserving syntax and limit admission', async () => {
  const f = mount('{"count":1}', { data: { Schema: '{"properties":{"count":{"minimum":10}}}' } });
  change('Data.count', '2'); click('Apply Data');
  expect(f.writes).toHaveBeenCalledExactlyOnceWith('{"count":2}');
  expect(screen.queryAllByRole('alert')).toHaveLength(0);
  await waitFor(() => expect(structuredDraftCount(getActiveEditTarget().documentKey!)).toBe(0));
  click('JSON'); change('Data (JSON)', '{'); click('Apply Data');
  expect(f.writes).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Invalid JSON syntax.')).toBeTruthy();
});

it('retains invalid drafts at their node and document and never redirects a commit', () => {
  const first = getActiveEditTarget();
  const f = mount(); click('JSON'); change('Data (JSON)', '{"unfinished":');
  f.update({ nodePath: 'Cell/Other', value: '{"name":"Other"}' });
  expect(input('Data.name').value).toBe('Other'); expect(f.writes).not.toHaveBeenCalled();
  f.update({ nodePath: 'Cell/Part' }); click('JSON');
  expect(input('Data (JSON)').value).toBe('{"unfinished":');
  let available = true;
  const second = { get available() { return available; }, documentKey: {} } as EditTarget;
  act(() => setActiveEditTarget(second));
  click('JSON'); expect(input('Data (JSON)').value).toBe('{"name":"Other"}');
  expect(f.writes).not.toHaveBeenCalled();
  change('Data (JSON)', '{"draft":true}');
  available = false;
  click('Apply Data'); expect(f.writes).not.toHaveBeenCalled();
  expect(screen.getByText(/original document is unavailable/)).toBeTruthy();
  act(() => setActiveEditTarget(first)); click('JSON');
  expect(input('Data (JSON)').value).toBe('{"name":"Other"}');
});

it('follows clean external changes and preserves dirty drafts with a visible conflict and keyboard reload', async () => {
  const f = mount('{"name":"A"}');
  const focused = input('Data.name'); focused.focus();
  f.update({ value: '{"name":"B"}' });
  expect(input('Data.name')).toBe(focused); expect(document.activeElement).toBe(focused);
  expect(focused.value).toBe('B');
  change('Data.name', 'draft'); f.update({ value: '{"name":"C"}' });
  expect(input('Data.name').value).toBe('draft'); expect(screen.getByText(/stored value changed/)).toBeTruthy();
  await userEvent.keyboard('{Escape}');
  expect(input('Data.name').value).toBe('C'); expect(screen.queryByText(/stored value changed/)).toBeNull();
  expect(f.writes).not.toHaveBeenCalled();
});

it('uses the document history for one edit per Apply, undo and redo across both views', async () => {
  const { viewer, doc, owner } = await startLayoutFixture();
  const pending: Promise<void>[] = [];
  setActiveEditTarget({ available: true, documentKey: doc, withTransaction: (label, fn) => {
    const applied = doc.withTransaction(label, fn); pending.push(applied); return applied;
  } } as EditTarget);
  owner.userData.realvirtual.MUData = { Data: '{"name":"A"}' };
  const f = mount('{"name":"A"}', { nodePath: 'Cell/Layout', viewer, onEdit: next => {
    pending.push(doc.setFieldAwaited('Cell/Layout', 'MUData', 'Data', next, owner.userData.realvirtual.MUData.Data));
  } });
  const read = () => owner.userData.realvirtual.MUData.Data as string;
  try {
    change('Data.name', 'B'); click('Apply Data');
    await act(async () => { await Promise.all(pending); }); f.update({ value: read() });
    expect(doc.ops).toHaveLength(1); expect(JSON.parse(read()).name).toBe('B');
    click('JSON');
    await act(async () => { await doc.undo(); }); f.update({ value: read() });
    expect(JSON.parse(input('Data (JSON)').value).name).toBe('A');
    await act(async () => { await doc.redo(); }); f.update({ value: read() });
    expect(JSON.parse(input('Data (JSON)').value).name).toBe('B');
    change('Data (JSON)', '{"name":"C"}'); click('Apply Data');
    await act(async () => { await Promise.all(pending); }); f.update({ value: read() });
    expect(doc.ops).toHaveLength(2); expect(JSON.parse(read()).name).toBe('C');
    click('Fields'); expect(input('Data.name').value).toBe('C');
    await act(async () => { await doc.undo(); }); f.update({ value: read() });
    expect(doc.ops).toHaveLength(1); expect(JSON.parse(read()).name).toBe('B');
    expect(input('Data.name').value).toBe('B');
    await act(async () => { await doc.redo(); }); f.update({ value: read() });
    expect(doc.ops).toHaveLength(2); expect(JSON.parse(read()).name).toBe('C');
    expect(input('Data.name').value).toBe('C');
  } finally { f.unmount(); doc.dispose(); }
});

it('edits, adds, removes and reorders up to six paths with suggestions and local errors', () => {
  const input = (name: string) => screen.getByRole('combobox', { name }) as HTMLInputElement;
  const change = (name: string, value: string) => fireEvent.change(input(name), { target: { value } });
  const f = mount('', { fieldName: 'LabelPaths', value: ['name'], data: { Data: '{"name":"A","order":{"id":1},"a.b":true}' } });
  expect(muDataPathSuggestions('{"order":{"id":1},"a.b":true}')).toEqual(['order', 'order.id', '["a.b"]']);
  expect(Array.from(document.querySelectorAll('datalist option')).map(option => option.getAttribute('value'))).toContain('order.id');
  change('LabelPaths 1', 'order..id'); click('Apply LabelPaths'); expect(f.writes).not.toHaveBeenCalled();
  expect(screen.getByRole('alert').textContent).toMatch(/column/);
  change('LabelPaths 1', 'order.id');
  for (let i = 1; i < 6; i++) click('Add path');
  expect((screen.getByRole('button', { name: 'Add path' }) as HTMLButtonElement).disabled).toBe(true);
  change('LabelPaths 2', 'name'); click('Move path 2 up');
  expect(input('LabelPaths 1').value).toBe('name');
  click('Remove path 6'); click('Apply LabelPaths');
  expect(f.writes).toHaveBeenCalledExactlyOnceWith(['name', 'order.id', '', '', '']);
});

it('keeps the standard readonly gate and registered value-editor presentation', () => {
  registerMUDataFieldRenderers();
  for (const field of ['Data', 'LabelPaths']) expect(fieldRendererRegistry.isValueEditor('MUData', field)).toBe(true);
  const edit = vi.fn();
  render(<ComponentSection nodePath="Cell/Part" componentType="MUData" data={{ Data: '{"a":1}', Schema: '', LabelPaths: ['a'] }}
    overriddenFields={new Set()} consumedOnly={false} readOnlyLive onFieldEdit={edit} onFieldReset={() => {}}
    onResetComponent={() => {}} viewer={null} signalStore={null} />);
  expect(screen.queryByRole('textbox')).toBeNull(); expect(screen.queryByRole('button', { name: 'Apply Data' })).toBeNull();
  expect(edit).not.toHaveBeenCalled();
});

it('loads Monaco only on JSON demand and preserves typed text when loading fails', async () => {
  loader.fail = true;
  localStorage.setItem(JSON_EDITOR_LS_KEY, '1');
  const f = mount('{"name":"A"}');
  expect(loader.calls).toBe(0);
  change('Data.name', 'draft');
  await act(async () => { click('JSON'); });
  expect(loader.calls).toBe(1);
  expect(JSON.parse(input('Data (JSON)').value).name).toBe('draft');
  change('Data (JSON)', '{"still":'); click('Fields'); click('JSON');
  expect(input('Data (JSON)').value).toBe('{"still":'); expect(f.writes).not.toHaveBeenCalled();
});

it('shares real Monaco edits with the field projection and keeps its model and focus through view changes', async () => {
  localStorage.setItem(JSON_EDITOR_LS_KEY, '1');
  const monaco = await loadJsonMonaco();
  const f = mount('{"name":"A","count":1}');
  click('JSON');
  await waitFor(() => expect(screen.getByTestId('rv-data-json-editor-monaco').getAttribute('style')).toContain('height'));
  await waitFor(() => expect(monaco.editor.getModels().some(model => model.uri.authority === 'mudata.data')).toBe(true));
  const model = monaco.editor.getModels().find(model => model.uri.authority === 'mudata.data')!;
  await act(async () => { model.setValue('{"name":"JSON draft","count":1}'); });
  click('Fields'); expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Fields' }));
  expect(input('Data.name').value).toBe('JSON draft');
  change('Data.count', '2'); click('JSON');
  expect(JSON.parse(model.getValue())).toEqual({ name: 'JSON draft', count: 2 });
  expect(monaco.editor.getModels().find(candidate => candidate.uri.authority === 'mudata.data')).toBe(model);
  click('Apply Data'); expect(f.writes).toHaveBeenCalledTimes(1);
  expect(JSON.parse(f.writes.mock.calls[0][0])).toEqual({ name: 'JSON draft', count: 2 });
}, 60_000);

it('uses the same validating fallback on touch without requesting Monaco', () => {
  localStorage.setItem(JSON_EDITOR_LS_KEY, '1'); device.touch = true;
  const f = mount(); click('JSON'); change('Data (JSON)', '{'); click('Apply Data');
  expect(loader.calls).toBe(0); expect(f.writes).not.toHaveBeenCalled();
});

it('keeps a removed node draft away from its replacement at the same path', () => {
  const f = mount('{"name":"A"}');
  change('Data.name', 'A draft');
  const writesB = vi.fn();
  f.replaceNode('Cell/Part');
  f.update({ value: '{"name":"B"}', onEdit: value => writesB(value) });
  expect(input('Data.name').value).toBe('B');
  click('Apply Data');
  expect(f.writes).not.toHaveBeenCalled(); expect(writesB).not.toHaveBeenCalled();
  change('Data.name', 'B draft'); click('Apply Data');
  expect(writesB).toHaveBeenCalledExactlyOnceWith('{"name":"B draft"}');
  expect(f.writes).not.toHaveBeenCalled();
});

it('refuses a captured node after replacement even before the inspector rerenders', () => {
  const f = mount('{"name":"A"}');
  change('Data.name', 'draft'); f.replaceNode('Cell/Part'); click('Apply Data');
  expect(f.writes).not.toHaveBeenCalled();
  expect(screen.getByText(/original node is unavailable/i)).toBeTruthy();
});

it('separates occurrence addresses and numbered component keys and preserves drafts through renames', () => {
  const f = mount('{"name":"A"}');
  const a = f.replaceNode('Cell/Part', 'placement-a#shared-id');
  f.update({}); change('Data.name', 'A draft');
  f.replaceNode('Cell/Other', 'placement-b#shared-id');
  f.update({ nodePath: 'Cell/Other', value: '{"name":"B"}' });
  expect(input('Data.name').value).toBe('B');
  f.nodes.set('Cell/Renamed', a); f.nodes.delete('Cell/Part');
  f.update({ nodePath: 'Cell/Renamed', value: '{"name":"A"}' });
  expect(input('Data.name').value).toBe('A draft');
  f.update({ componentType: 'MUData_2', value: '{"name":"second component"}' });
  expect(input('Data.name').value).toBe('second component');
  f.update({ componentType: 'MUData', value: '{"name":"A"}' });
  expect(input('Data.name').value).toBe('A draft');
});

it('rechecks the captured origin inside a deferred transaction before invoking the row callback', async () => {
  let run!: () => Promise<void>;
  let finish!: () => void;
  const transaction = vi.fn((_label: string, fn: () => Promise<void>) => new Promise<void>((resolve, reject) => {
    run = async () => { try { await fn(); resolve(); } catch (error) { reject(error); } };
    finish = () => { void run(); };
  }));
  setActiveEditTarget({ available: true, documentKey: {}, withTransaction: transaction } as unknown as EditTarget);
  const f = mount('{"name":"A"}');
  change('Data.name', 'draft'); click('Apply Data');
  f.replaceNode('Cell/Part');
  await act(async () => { finish(); });
  expect(f.writes).not.toHaveBeenCalled();
  expect(screen.getByText(/original node is unavailable/i)).toBeTruthy();
});

it('clears pending after transaction rejection and retries the unchanged draft', async () => {
  const transaction = vi.fn(async (_label: string, fn: () => Promise<void>) => { await fn(); });
  transaction.mockRejectedValueOnce(new Error('Write refused'));
  setActiveEditTarget({ available: true, documentKey: {}, withTransaction: transaction } as unknown as EditTarget);
  const f = mount('{"name":"A"}'); click('JSON'); change('Data (JSON)', '{"name":"draft"}');
  await act(async () => { click('Apply Data'); });
  expect(transaction).toHaveBeenCalledTimes(1); expect(f.writes).not.toHaveBeenCalled();
  expect(screen.getByText(/Write refused/)).toBeTruthy();
  expect(input('Data (JSON)').value).toBe('{"name":"draft"}');
  await act(async () => { click('Apply Data'); });
  expect(transaction).toHaveBeenCalledTimes(2);
  expect(f.writes).toHaveBeenCalledExactlyOnceWith('{"name":"draft"}');
  expect(screen.queryByText(/Write refused/)).toBeNull();
});

it.for(['hmi', 'editor'])('offers omitted MUData properties through the actual Inspector in %s and authors Data only on Apply', async (mode, { onTestFinished }) => {
  await import('../src/core/engine/rv-mu-data');
  const consumedOnlyKey = 'rv-inspector-consumed-only';
  const previousConsumedOnly = localStorage.getItem(consumedOnlyKey);
  const previousAsset = getActiveAssetContext();
  onTestFinished(() => {
    setActiveAssetContext(previousAsset);
    if (previousConsumedOnly === null) localStorage.removeItem(consumedOnlyKey);
    else localStorage.setItem(consumedOnlyKey, previousConsumedOnly);
  });
  localStorage.setItem(consumedOnlyKey, 'true');
  const f = await startLayoutFixture();
  onTestFinished(() => f.doc.dispose());
  const path = 'Cell/Target';
  const fields = [{ Name: 'Code', Type: 'Text', Default: 'A', ShowOnLabel: false },
    { Name: 'Count', Type: 'Int', Default: 1, ShowOnLabel: false }];
  f.target.userData.realvirtual = { MUData: { Fields: fields } };
  const editor = new RvExtrasEditorPlugin();
  Object.assign(editor, { _viewer: f.viewer });
  Object.assign(f.viewer, {
    getPlugin: (id: string) => id === 'rv-extras-editor' ? editor : undefined,
    bakeRegistry: { revision: 0 },
    modes: modeManagerDouble({ activeMode: mode }),
    features: new FeatureLoader(f.viewer),
  });
  setActiveAssetContext(mode === 'editor' ? { viewer: f.viewer, doc: f.doc } : null);
  const write = vi.fn((...args: Parameters<EditTarget['setField']>) => f.doc.setFieldAwaited(...args));
  setActiveEditTarget({ available: true, documentKey: f.doc, persistsTo: 'asset', setField: vi.fn(), unsetField: vi.fn(),
    setFieldAsync: write, withTransaction: (label, fn) => f.doc.withTransaction(label, fn),
  } as EditTarget);
  persistCollapsed('rv-inspector-section-collapsed', `${path}:MUData`, false);
  persistCollapsed('rv-inspector-group-collapsed', 'MUData:Data', false);
  registerMUDataFieldRenderers();
  editor.selectNode(path, true);
  render(<RVViewerProvider value={f.viewer}><PropertyInspector viewer={f.viewer} /></RVViewerProvider>);
  await screen.findByRole('button', { name: 'MUData', expanded: true }, { timeout: 15000 });
  // Active fields are consumed configuration, including default-valued properties.
  await screen.findByRole('button', { name: 'Apply Data' }, { timeout: 15000 });
  await screen.findByRole('button', { name: 'Data', expanded: true }, { timeout: 15000 });
  expect(screen.queryByRole('textbox', { name: 'Schema (JSON)' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Add path' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Apply LabelPaths' })).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'LabelPaths 1' })).toBeNull();
  expect(input('New value name').value).toBe('');
  expect(screen.queryByRole('textbox', { name: 'Data.Code' })).toBeNull();
  click('JSON');
  expect(input('Data (JSON)').value).toBe('{}');
  click('Fields');
  click('Showing active fields only — click to show all');
  expect(screen.getByRole('button', { name: 'Apply Data' })).toBeTruthy();
  expect(screen.queryByRole('textbox', { name: 'Schema (JSON)' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Apply LabelPaths' })).toBeTruthy();
  expect(f.target.userData.realvirtual.MUData).toEqual({ Fields: fields });
  expect(f.doc.ops).toHaveLength(0);
  expect(write).not.toHaveBeenCalled();
  change('New value name', 'order'); click('Add value');
  change('Data.order', 'new');
  await act(async () => { click('Apply Data'); });
  await waitFor(() => expect(f.target.userData.realvirtual.MUData.Data).toBe('{"order":"new"}'));
  await waitFor(() => expect(structuredDraftCount(f.doc)).toBe(0));
  expect(write).toHaveBeenCalledExactlyOnceWith(path, 'MUData', 'Data', '{"order":"new"}', undefined);
  expect(f.target.userData.realvirtual.MUData).toEqual({ Fields: fields, Data: '{"order":"new"}' });
  expect(f.doc.ops).toHaveLength(1);
});

it('keeps a refused draft through the actual Inspector callback and waits for the unlocked write to finish', async ({ onTestFinished }) => {
  // The real inspector hides component types without their runtime schema registration.
  await import('../src/core/engine/rv-mu-data');
  const consumedOnlyKey = 'rv-inspector-consumed-only';
  const previousConsumedOnly = localStorage.getItem(consumedOnlyKey);
  onTestFinished(() => {
    if (previousConsumedOnly === null) localStorage.removeItem(consumedOnlyKey);
    else localStorage.setItem(consumedOnlyKey, previousConsumedOnly);
  });
  localStorage.setItem(consumedOnlyKey, 'true');
  const f = await startLayoutFixture();
  onTestFinished(() => f.doc.dispose());
  const path = 'Cell/Target';
  const layout = f.target.parent!;
  layout.userData.realvirtual = { LayoutObject: { Locked: true } };
  f.target.userData.realvirtual = { MUData: { Data: '{"name":"A"}', Fields: [] } };
  const editor = new RvExtrasEditorPlugin();
  Object.assign(editor, { _viewer: f.viewer });
  Object.assign(f.viewer, {
    getPlugin: (id: string) => id === 'rv-extras-editor' ? editor : undefined,
    bakeRegistry: { revision: 0 },
    modes: modeManagerDouble({ activeMode: 'hmi' }),
    features: new FeatureLoader(f.viewer),
  });
  const documentKey = f.doc;
  let finish!: () => void, reject!: (error: Error) => void;
  const write = vi.fn(async (...args: Parameters<EditTarget['setField']>) => {
    await new Promise<void>((resolve, fail) => { finish = resolve; reject = fail; });
    await f.doc.setFieldAwaited(...args);
  });
  setActiveEditTarget({ available: true, documentKey, persistsTo: 'asset', setField: vi.fn(), unsetField: vi.fn(),
    setFieldAsync: write, withTransaction: (label, fn) => f.doc.withTransaction(label, fn),
  } as EditTarget);
  persistCollapsed('rv-inspector-section-collapsed', `${path}:MUData`, false);
  persistCollapsed('rv-inspector-group-collapsed', 'MUData:Data', false);
  registerMUDataFieldRenderers();
  editor.selectNode(path, true);
  expect(editor.getSnapshot()).toMatchObject({ selectedNode: f.viewer.registry!.getNode(path), selectedNodePath: path, showInspector: true });
  render(<RVViewerProvider value={f.viewer}><PropertyInspector viewer={f.viewer} /></RVViewerProvider>);
  await screen.findByRole('button', { name: 'MUData', expanded: true }, { timeout: 15000 });
  await screen.findByRole('button', { name: 'Data', expanded: true }, { timeout: 15000 });
  expect(screen.getAllByRole('button', { name: 'Close' })).toHaveLength(1);
  expect(screen.getByRole('button', { name: /Showing active fields only/ })).toBeTruthy();
  await screen.findByRole('button', { name: 'Apply Data' }, { timeout: 15000 });
  change('Data.name', 'draft');
  const overlayWrite = vi.spyOn(editor, 'updateOverlayField');
  await act(async () => { click('Apply Data'); });
  expect(overlayWrite).toHaveBeenCalledTimes(1);
  expect(f.target.userData.realvirtual.MUData.Data).toBe('{"name":"A"}');
  expect(write).not.toHaveBeenCalled();
  expect(input('Data.name').value).toBe('draft');
  expect(structuredDraftCount(documentKey)).toBe(1);
  expect(screen.getByText('Not applied — LayoutObject AuxScene/Cell is locked')).toBeTruthy();
  layout.userData.realvirtual.LayoutObject.Locked = false;
  await act(async () => { click('Apply Data'); });
  expect(overlayWrite).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenCalledExactlyOnceWith(path, 'MUData', 'Data', '{"name":"draft"}', '{"name":"A"}');
  // A requested write leaves both the document projection and baseline confirmed at A.
  expect(f.target.userData.realvirtual.MUData.Data).toBe('{"name":"A"}');
  expect(structuredDraftCount(documentKey)).toBe(1);
  expect(input('Data.name').disabled).toBe(true);
  expect(screen.getByLabelText('Data field').getAttribute('aria-busy')).toBe('true');
  expect(screen.getByRole('status').textContent).toBe('Applying...');
  await act(async () => { reject(new Error('Async refused')); });
  await waitFor(() => expect(input('Data.name').disabled).toBe(false));
  expect(f.doc.ops).toHaveLength(0);
  expect(f.target.userData.realvirtual.MUData.Data).toBe('{"name":"A"}');
  expect(input('Data.name').value).toBe('draft');
  expect(structuredDraftCount(documentKey)).toBe(1);
  expect(screen.getByText(/Async refused/)).toBeTruthy();
  await act(async () => { click('Apply Data'); });
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith(path, 'MUData', 'Data', '{"name":"draft"}', '{"name":"A"}');
  expect(f.target.userData.realvirtual.MUData.Data).toBe('{"name":"A"}');
  await act(async () => { finish(); });
  await waitFor(() => expect(structuredDraftCount(documentKey)).toBe(0));
  expect(f.target.userData.realvirtual.MUData.Data).toBe('{"name":"draft"}');
  expect(f.doc.ops).toHaveLength(1);
  expect(screen.queryByText(/Async refused/)).toBeNull();
  expect(screen.queryByText('Not applied — LayoutObject AuxScene/Cell is locked')).toBeNull();
});

function fullDataDocument(): string {
  return JSON.stringify(Object.fromEntries(Array.from({ length: 16 }, (_, index) =>
    [`k${String(index).padStart(2, '0')}`, 'x'.repeat(index < 15 ? 256 : 111)])));
}

it('blocks Data at the effective Data plus Fields bound using the runtime loader', () => {
  const text = fullDataDocument();
  expect(canonicalMuDataText(JSON.parse(text))).toMatchObject({ ok: true, bytes: 4096 });
  const fields = [{ Name: 'Code', Type: 'Text' as const, Default: 'A', ShowOnLabel: false }];
  const runtime = loadMuDataDocumentConfig({ Data: text, Fields: fields });
  expect(runtime.issues).toContainEqual({ code: 'mu-data-limit', detail: 'Maximum canonical JSON size is 4096 UTF-8 bytes.' });
  expect(muDataJsonIssues(text, fields)).toContainEqual({ path: [], severity: 'error',
    message: 'Maximum canonical JSON size is 4096 UTF-8 bytes.' });
  const f = mount('{}', { data: { Fields: fields } }); click('JSON'); change('Data (JSON)', text);
  expect((screen.getByRole('button', { name: 'Apply Data' }) as HTMLButtonElement).disabled).toBe(true);
  const field = within(f.container);
  expect(field.getAllByRole('alert')).toHaveLength(1);
  expect(field.getByRole('alert', { name: 'Data validation' }).textContent).toBe('Maximum canonical JSON size is 4096 UTF-8 bytes.');
  expect(field.getAllByText('Maximum canonical JSON size is 4096 UTF-8 bytes.')).toHaveLength(1);
  click('Apply Data'); expect(f.writes).not.toHaveBeenCalled();
});

it('blocks a Fields Default edit at the same effective document bound', () => {
  const writes = vi.fn();
  render(<MUDataStructListRenderer value={[{ Name: 'Code', Type: 'Text', Default: '', ShowOnLabel: false }]}
    fieldName="Fields" componentType="MUData" nodePath="Cell/Part" viewer={null} signalStore={null}
    data={{ Data: fullDataDocument() }} onEdit={writes} />);
  change('Fields[0].Default', 'A'); fireEvent.blur(input('Fields[0].Default'));
  expect(input('Fields[0].Default').value).toBe('A');
  expect(input('Fields[0].Default').getAttribute('aria-invalid')).toBe('true');
  expect(screen.getAllByText(/Maximum canonical JSON size/).length).toBeGreaterThan(0);
  expect(writes).not.toHaveBeenCalled();
});

it('blocks adding a Fields start value when the existing effective document is exactly at the limit', () => {
  const writes = vi.fn();
  const { container } = render(<MUDataStructListRenderer value={[{ Name: 'Code', Type: 'Text', Default: null, ShowOnLabel: false }]}
    fieldName="Fields" componentType="MUData" nodePath="Cell/Part" viewer={null} signalStore={null}
    data={{ Data: fullDataDocument() }} onEdit={writes} />);
  const field = within(container);
  expect(field.queryAllByRole('alert')).toHaveLength(0);
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Fields[0].Default state' }));
  fireEvent.click(screen.getByRole('option', { name: 'Value' }));
  expect(field.getAllByRole('alert')).toHaveLength(1);
  expect(field.getByRole('alert').textContent).toBe('Maximum canonical JSON size is 4096 UTF-8 bytes.');
  expect(writes).not.toHaveBeenCalled();
  expect(screen.queryByRole('textbox', { name: 'Fields[0].Default' })).toBeNull();
});


it('uses value types for keys in free JSON Data', () => {
  const f = mount('{"text":"A","count":1,"flag":true,"nested":[]}');
  expect(input('Data.text').value).toBe('A'); expect(input('Data.count').value).toBe('1');
  expect(screen.getByRole('checkbox', { name: 'Data.flag' })).toBeTruthy();
  expect(screen.getByText('[0] — Edit in JSON view')).toBeTruthy();
  expect(f.writes).not.toHaveBeenCalled();
});


it('retains only unsaved texts and releases them on Apply, Reload, document change and model teardown', async () => {
  const documentKey = getActiveEditTarget().documentKey!;
  const clean = mount('{"name":"A"}');
  expect(structuredDraftCount(documentKey)).toBe(0);
  clean.unmount(); expect(structuredDraftCount(documentKey)).toBe(0);
  for (let i = 0; i < 100; i++) {
    const visited = mount('{"name":"A"}', { nodePath: `Cell/Clean${i}`, viewer: clean.viewer });
    visited.unmount();
  }
  expect(structuredDraftCount(documentKey)).toBe(0);
  expect(structuredDraftEntryCount(documentKey)).toBe(0);
  const f = mount('{"name":"A"}');
  change('Data.name', 'draft'); expect(structuredDraftCount(documentKey)).toBe(1);
  expect(structuredDraftEntryCount(documentKey)).toBe(1);
  const fieldKey = JSON.stringify([1, f.viewer.registry!.getAddressForNode(f.nodes.get('Cell/Part')!), 'MUData', 'Data']);
  expect(hasJsonDraft(jsonFieldUri('MUData', 'Data', jsonDocumentId(documentKey), fieldKey))).toBe(false);
  await act(async () => { click('Apply Data'); });
  expect(structuredDraftCount(documentKey)).toBe(0);
  expect(structuredDraftEntryCount(documentKey)).toBe(0);
  change('Data.name', 'next draft'); f.update({ value: '{"name":"external"}' }); click('Reload');
  expect(structuredDraftCount(documentKey)).toBe(0);
  expect(structuredDraftEntryCount(documentKey)).toBe(0);
  change('Data.name', 'unsaved');
  act(() => setActiveEditTarget({ available: true, documentKey: {}, withTransaction: async (_label, fn) => { await fn(); } } as EditTarget));
  expect(structuredDraftCount(documentKey)).toBe(0);
  expect(structuredDraftEntryCount(documentKey)).toBe(0);
  const nextKey = getActiveEditTarget().documentKey!;
  change('Data.name', 'model draft'); expect(structuredDraftCount(nextKey)).toBe(1);
  f.unmount(); act(() => f.emit('model-cleared'));
  expect(structuredDraftCount(nextKey)).toBe(0);
  expect(structuredDraftEntryCount(nextKey)).toBe(0);
});

it('keeps Monaco URIs at the stable origin and retries a refused transaction from Monaco', async () => {
  localStorage.setItem(JSON_EDITOR_LS_KEY, '1');
  const transaction = vi.fn(async (_label: string, fn: () => Promise<void>) => { await fn(); });
  transaction.mockRejectedValueOnce(new Error('Monaco write refused'));
  const documentKey = {};
  setActiveEditTarget({ available: true, documentKey, withTransaction: transaction } as unknown as EditTarget);
  const monaco = await loadJsonMonaco();
  const f = mount('{"name":"A"}');
  const uriFor = () => jsonFieldUri('MUData', 'Data', jsonDocumentId(documentKey), JSON.stringify([
    1, f.viewer.registry!.getAddressForNode(f.nodes.get('Cell/Part')!), 'MUData', 'Data',
  ]));
  const firstUri = uriFor(); click('JSON');
  await waitFor(() => expect(monaco.editor.getModel(monaco.Uri.parse(firstUri))).toBeTruthy());
  const first = monaco.editor.getModel(monaco.Uri.parse(firstUri))!;
  await act(async () => { first.setValue('{"name":"draft"}'); });
  const editor = monaco.editor.getEditors().find(editor => editor.getModel() === first)!;
  editor.focus();
  await act(async () => { await userEvent.keyboard('{Control>}{Enter}{/Control}'); });
  expect(transaction).toHaveBeenCalledTimes(1);
  expect(first.getValue()).toBe('{"name":"draft"}');
  expect(screen.getAllByText(/Monaco write refused/).length).toBeGreaterThan(0);
  await act(async () => { await userEvent.keyboard('{Control>}{Enter}{/Control}'); });
  expect(transaction).toHaveBeenCalledTimes(2);
  expect(f.writes).toHaveBeenCalledExactlyOnceWith('{"name":"draft"}');
  expect(structuredDraftCount(documentKey)).toBe(0);
  await act(async () => { first.setValue('{"name":"A unsaved"}'); });
  const writesB = vi.fn(); f.replaceNode('Cell/Part');
  f.update({ value: '{"name":"B"}', onEdit: value => writesB(value) });
  const secondUri = uriFor(); expect(secondUri).not.toBe(firstUri); click('JSON');
  await waitFor(() => expect(monaco.editor.getModel(monaco.Uri.parse(secondUri))).toBeTruthy());
  expect(monaco.editor.getModel(monaco.Uri.parse(secondUri))!.getValue()).toBe('{"name":"B"}');
  expect(writesB).not.toHaveBeenCalled();
  f.unmount(); await act(async () => {});
  expect(hasJsonDraft(firstUri)).toBe(false); expect(hasJsonDraft(secondUri)).toBe(false);
});

it('retries a rejected LabelPaths draft and removes it after a successful transaction', async () => {
  const documentKey = {};
  const transaction = vi.fn(async (_label: string, fn: () => Promise<void>) => { await fn(); });
  transaction.mockRejectedValueOnce(new Error('Paths refused'));
  setActiveEditTarget({ available: true, documentKey, withTransaction: transaction } as unknown as EditTarget);
  const f = mount('', { fieldName: 'LabelPaths', value: ['name'] });
  const path = screen.getByRole('combobox', { name: 'LabelPaths 1' }) as HTMLInputElement;
  fireEvent.change(path, { target: { value: 'order.id' } });
  await act(async () => { click('Apply LabelPaths'); });
  expect(path.value).toBe('order.id'); expect(structuredDraftCount(documentKey)).toBe(1);
  expect(screen.getByText(/Paths refused/)).toBeTruthy();
  await act(async () => { click('Apply LabelPaths'); });
  expect(transaction).toHaveBeenCalledTimes(2);
  expect(f.writes).toHaveBeenCalledExactlyOnceWith(['order.id']);
  expect(structuredDraftCount(documentKey)).toBe(0);
});

it('does not resurrect released document drafts when an outstanding transaction rejects', async () => {
  const documentKey = {};
  let reject!: (error: Error) => void;
  setActiveEditTarget({ available: true, documentKey, withTransaction: () => new Promise<void>((_resolve, fail) => { reject = fail; }) } as unknown as EditTarget);
  const f = mount('{"name":"A"}'); change('Data.name', 'draft'); click('Apply Data');
  expect(structuredDraftCount(documentKey)).toBe(1);
  expect(input('Data.name').disabled).toBe(true);
  expect(screen.getByLabelText('Data field').getAttribute('aria-busy')).toBe('true');
  act(() => f.emit('model-cleared'));
  expect(structuredDraftCount(documentKey)).toBe(0);
  expect(structuredDraftEntryCount(documentKey)).toBe(0);
  expect(structuredApplyQueueCount(documentKey)).toBe(0);
  expect(input('Data.name').disabled).toBe(false);
  expect(screen.getByLabelText('Data field').getAttribute('aria-busy')).toBe('false');
  expect(input('Data.name').value).toBe('draft');
  expect(screen.getByText(/The original document was released/)).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
  await act(async () => { reject(new Error('Model released')); });
  expect(structuredDraftCount(documentKey)).toBe(0);
  expect(structuredDraftEntryCount(documentKey)).toBe(0);
  expect(input('Data.name').disabled).toBe(false);
  expect(screen.getByLabelText('Data field').getAttribute('aria-busy')).toBe('false');
  expect(input('Data.name').value).toBe('draft');
  expect(screen.getByText(/The original document was released/)).toBeTruthy();
  expect(f.writes).not.toHaveBeenCalled();
});

it.each([false, true])('cancels a running transaction and its queued Apply on release (late success: %s)', async lateSuccess => {
  const documentKey = getActiveEditTarget().documentKey!;
  const gate = deferredWrite();
  const entered = deferredWrite();
  let continuation: Promise<void> | undefined;
  const transaction = vi.fn((_label: string, fn: () => Promise<void>) => {
    continuation = gate.promise.then(async () => {
      entered.resolve();
      await fn();
    });
    return continuation;
  });
  setActiveEditTarget({ available: true, documentKey, withTransaction: transaction } as unknown as EditTarget);
  const data = mount('{"name":"A"}');
  const pathsWrite = vi.fn();
  const paths = render(<MUDataJsonField fieldName="LabelPaths" componentType="MUData" nodePath="Cell/Part"
    viewer={data.viewer} signalStore={null} value={['name']} onEdit={pathsWrite} />);
  change('Data.name', 'B'); click('Apply Data');
  const path = screen.getByRole('combobox', { name: 'LabelPaths 1' }) as HTMLInputElement;
  fireEvent.change(path, { target: { value: 'order.id' } }); click('Apply LabelPaths');
  expect(transaction).toHaveBeenCalledTimes(1);
  expect(structuredApplyQueueCount(documentKey)).toBe(2);
  expect(input('Data.name').disabled).toBe(true); expect(path.disabled).toBe(true);
  act(() => data.emit('model-cleared'));
  expect(structuredApplyQueueCount(documentKey)).toBe(0);
  expect(structuredDraftCount(documentKey)).toBe(0);
  expect(structuredDraftEntryCount(documentKey)).toBe(0);
  const assertReleased = () => {
    expect(input('Data.name').disabled).toBe(false); expect(path.disabled).toBe(false);
    expect(input('Data.name').value).toBe('B'); expect(path.value).toBe('order.id');
    expect(screen.getByLabelText('Data field').getAttribute('aria-busy')).toBe('false');
    expect(screen.getByLabelText('LabelPaths field').getAttribute('aria-busy')).toBe('false');
    expect(screen.getAllByText(/The original document was released/)).toHaveLength(2);
    expect(screen.queryByRole('status')).toBeNull();
  };
  assertReleased();
  if (lateSuccess) {
    await act(async () => { gate.resolve(); await entered.promise; await continuation?.catch(() => {}); });
    assertReleased();
    expect(structuredApplyQueueCount(documentKey)).toBe(0);
    expect(structuredDraftEntryCount(documentKey)).toBe(0);
  }
  // The other case deliberately leaves the commit promise pending after release.
  expect(transaction).toHaveBeenCalledTimes(1);
  expect(data.writes).not.toHaveBeenCalled(); expect(pathsWrite).not.toHaveBeenCalled();
  paths.unmount(); data.unmount();
});

it('ignores a successful completion after release, including after the same document is reopened', async () => {
  const documentKey = getActiveEditTarget().documentKey!;
  const gate = deferredWrite();
  const written = deferredWrite();
  setActiveEditTarget({ available: true, documentKey, withTransaction: async (_label: string, fn: () => Promise<void>) => {
    await fn(); written.resolve(); await gate.promise;
  } } as unknown as EditTarget);
  const f = mount('{"name":"A"}'); change('Data.name', 'B'); click('Apply Data');
  await act(async () => { await written.promise; });
  expect(f.writes).toHaveBeenCalledExactlyOnceWith('{"name":"B"}');
  act(() => f.emit('model-cleared'));
  expect(input('Data.name').disabled).toBe(false);
  expect(input('Data.name').value).toBe('B');
  expect(screen.getByText(/The original document was released/)).toBeTruthy();
  expect(structuredDraftEntryCount(documentKey)).toBe(0);
  f.unmount();
  const reopened = mount('{"name":"A"}'); change('Data.name', 'new draft');
  expect(structuredDraftEntryCount(documentKey)).toBe(1);
  await act(async () => { gate.resolve(); });
  expect(input('Data.name').disabled).toBe(false);
  expect(input('Data.name').value).toBe('new draft');
  expect(structuredDraftEntryCount(documentKey)).toBe(1);
  expect(structuredApplyQueueCount(documentKey)).toBe(0);
  expect(reopened.writes).not.toHaveBeenCalled();
});

it.each([false, true])('ignores a running write completion after release (accepted: %s)', async accepted => {
  const documentKey = getActiveEditTarget().documentKey!;
  const gate = deferredWrite();
  const completion = gate.promise.then(() => {
    node.userData.realvirtual.MUData.Data = '{"name":"B"}';
  });
  const writes = vi.fn(() => ({ ok: true, done: completion }));
  const f = mount('{"name":"A"}', { onEdit: writes });
  const node = f.nodes.get('Cell/Part')!;
  node.userData.realvirtual.MUData.Data = '{"name":"A"}';
  const pathsWrite = vi.fn();
  const paths = render(<MUDataJsonField fieldName="LabelPaths" componentType="MUData" nodePath="Cell/Part"
    viewer={f.viewer} signalStore={null} value={['name']} onEdit={pathsWrite} />);
  change('Data.name', 'B'); click('Apply Data');
  const path = screen.getByRole('combobox', { name: 'LabelPaths 1' }) as HTMLInputElement;
  fireEvent.change(path, { target: { value: 'order.id' } }); click('Apply LabelPaths');
  expect(writes).toHaveBeenCalledTimes(1);
  expect(pathsWrite).not.toHaveBeenCalled();
  expect(structuredApplyQueueCount(documentKey)).toBe(2);
  expect(screen.getByLabelText('Data field').getAttribute('aria-busy')).toBe('true');
  expect(input('Data.name').disabled).toBe(true); expect(path.disabled).toBe(true);
  act(() => f.emit('model-cleared'));
  const assertReleased = () => {
    expect(screen.getByLabelText('Data field').getAttribute('aria-busy')).toBe('false');
    expect(screen.getByLabelText('LabelPaths field').getAttribute('aria-busy')).toBe('false');
    expect(input('Data.name').disabled).toBe(false); expect(path.disabled).toBe(false);
    expect(input('Data.name').value).toBe('B'); expect(path.value).toBe('order.id');
    expect(screen.getAllByText(/The original document was released/)).toHaveLength(2);
    expect(screen.queryByRole('status')).toBeNull();
    expect(structuredDraftEntryCount(documentKey)).toBe(0);
    expect(structuredApplyQueueCount(documentKey)).toBe(0);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(pathsWrite).not.toHaveBeenCalled();
  };
  assertReleased();
  await act(async () => {
    if (accepted) gate.resolve(); else gate.reject(new Error('Late write refusal'));
    await completion.catch(() => {});
  });
  assertReleased();
  expect(node.userData.realvirtual.MUData.Data).toBe(accepted ? '{"name":"B"}' : '{"name":"A"}');
  paths.unmount(); f.unmount();
});

function deferredWrite() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}

const lifecycleCases = (['Data', 'LabelPaths'] as const).flatMap(fieldName =>
  [true, false].flatMap(returnBefore => [true, false].map(accepted => ({ fieldName, returnBefore, accepted }))));
it.each(lifecycleCases)('retains the $fieldName commit across selection (return before: $returnBefore, accepted: $accepted)', async ({ fieldName, returnBefore, accepted }) => {
  const { viewer, doc, owner, target } = await startLayoutFixture();
  const a = fieldName === 'Data' ? '{"name":"A"}' : ['name'];
  const b = fieldName === 'Data' ? '{"name":"B"}' : ['order.id'];
  const other = fieldName === 'Data' ? '{"name":"Other"}' : ['other'];
  owner.userData.realvirtual.MUData = { [fieldName]: a };
  target.userData.realvirtual = { MUData: { [fieldName]: other } };
  setActiveEditTarget({ available: true, documentKey: doc, withTransaction: (label, fn) => doc.withTransaction(label, fn) } as EditTarget);
  const gate = deferredWrite();
  const writes = vi.fn((next: unknown) => ({ ok: true, done: gate.promise.then(() =>
    doc.setFieldAwaited('Cell/Layout', 'MUData', fieldName, next, a)) }));
  const f = mount('', { fieldName, value: a, nodePath: 'Cell/Layout', viewer, onEdit: writes });
  const control = () => screen.getByRole(fieldName === 'Data' ? 'textbox' : 'combobox',
    { name: fieldName === 'Data' ? 'Data.name' : 'LabelPaths 1' }) as HTMLInputElement;
  try {
    fireEvent.change(control(), { target: { value: fieldName === 'Data' ? 'B' : 'order.id' } });
    // Both Data views, including an already mounted fallback, must be locked.
    if (fieldName === 'Data') { click('JSON'); click('Fields'); }
    click(`Apply ${fieldName}`);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(control().disabled).toBe(true);
    expect((screen.getByRole('button', { name: `Apply ${fieldName}` }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByLabelText(`${fieldName} field`).getAttribute('aria-busy')).toBe('true');
    expect(screen.getByRole('status').textContent).toBe('Applying...');
    if (fieldName === 'Data') {
      expect((screen.getByRole('button', { name: 'JSON' }) as HTMLButtonElement).disabled).toBe(true);
      expect((screen.getByRole('button', { name: 'Fields' }) as HTMLButtonElement).disabled).toBe(true);
      expect((f.container.querySelector('textarea[aria-label="Data (JSON)"]') as HTMLTextAreaElement).disabled).toBe(true);
    }
    fireEvent.change(control(), { target: { value: 'ignored' } });
    click(`Apply ${fieldName}`);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(owner.userData.realvirtual.MUData[fieldName]).toEqual(a);
    f.update({ nodePath: 'Cell/Target', value: other });
    const back = () => f.update({ nodePath: 'Cell/Layout', value: owner.userData.realvirtual.MUData[fieldName] });
    if (returnBefore) {
      back();
      expect(control().value).toBe(fieldName === 'Data' ? 'B' : 'order.id');
      expect(control().disabled).toBe(true);
      click(`Apply ${fieldName}`); expect(writes).toHaveBeenCalledTimes(1);
    }
    await act(async () => { if (accepted) gate.resolve(); else gate.reject(new Error('Delayed refusal')); });
    if (!returnBefore) back();
    await waitFor(() => expect(control().disabled).toBe(false));
    expect(control().value).toBe(fieldName === 'Data' ? 'B' : 'order.id');
    expect(owner.userData.realvirtual.MUData[fieldName]).toEqual(accepted ? b : a);
    expect(structuredDraftCount(doc)).toBe(accepted ? 0 : 1);
    expect(!!screen.queryByText(/Delayed refusal/)).toBe(!accepted);
    if (accepted) { click(`Apply ${fieldName}`); expect(writes).toHaveBeenCalledTimes(1); }
    f.update({ nodePath: 'Cell/Target', value: other }); back();
    expect(structuredDraftCount(doc)).toBe(accepted ? 0 : 1);
    expect(control().value).toBe(fieldName === 'Data' ? 'B' : 'order.id');
  } finally { f.unmount(); doc.dispose(); }
});

it.each([false, true])('serializes delayed Apply transactions in the real document (different fields: %s)', async differentFields => {
  const { viewer, doc, owner } = await startLayoutFixture();
  owner.userData.realvirtual.MUData = { Data: '{"name":"A"}', LabelPaths: ['name'] };
  const read = () => ({ ...owner.userData.realvirtual.MUData });
  const a = read();
  const gate = deferredWrite();
  const writes: string[] = [];
  let first = true;
  const commit = (field: string, next: unknown) => {
    writes.push(field);
    const wait = first ? gate.promise : Promise.resolve(); first = false;
    return { ok: true, done: wait.then(() => doc.setFieldAwaited('Cell/Layout', 'MUData', field, next,
      owner.userData.realvirtual.MUData[field])) };
  };
  setActiveEditTarget({ available: true, documentKey: doc, withTransaction: (label, fn) => doc.withTransaction(label, fn) } as EditTarget);
  const data = mount(a.Data, { nodePath: 'Cell/Layout', viewer, onEdit: next => commit('Data', next) });
  const paths = differentFields ? render(<MUDataJsonField fieldName="LabelPaths" componentType="MUData" nodePath="Cell/Layout"
    viewer={viewer} signalStore={null} value={a.LabelPaths} onEdit={next => commit('LabelPaths', next)} />) : undefined;
  try {
    change('Data.name', 'B'); click('Apply Data');
    expect(writes).toEqual(['Data']); expect(doc.ops).toHaveLength(0);
    if (differentFields) {
      fireEvent.change(screen.getByRole('combobox', { name: 'LabelPaths 1' }), { target: { value: 'order.id' } });
      click('Apply LabelPaths');
      expect(screen.getByLabelText('LabelPaths field').getAttribute('aria-busy')).toBe('true');
      expect(writes).toEqual(['Data']); // The second callback has not entered a nested transaction.
    } else {
      expect(input('Data.name').disabled).toBe(true);
      click('Apply Data'); expect(writes).toEqual(['Data']);
    }
    await act(async () => { gate.resolve(); });
    await waitFor(() => expect(input('Data.name').disabled).toBe(false));
    const b = { ...a, Data: '{"name":"B"}' };
    if (!differentFields) {
      data.update({ value: read().Data });
      expect(doc.ops).toHaveLength(1); expect(read()).toEqual(b);
      change('Data.name', 'C'); await act(async () => { click('Apply Data'); });
    }
    await waitFor(() => expect(structuredDraftCount(doc)).toBe(0));
    const c = differentFields ? { ...b, LabelPaths: ['order.id'] } : { ...b, Data: '{"name":"C"}' };
    expect(doc.ops).toHaveLength(2); expect(read()).toEqual(c);
    expect(writes).toEqual(differentFields ? ['Data', 'LabelPaths'] : ['Data', 'Data']);
    await act(async () => { await doc.undo(); });
    expect(doc.ops).toHaveLength(1); expect(read()).toEqual(b);
    await act(async () => { await doc.undo(); });
    expect(doc.ops).toHaveLength(0); expect(read()).toEqual(a);
  } finally { paths?.unmount(); data.unmount(); doc.dispose(); }
});

it.each(['Data', 'LabelPaths'] as const)('follows actual undo during a pending %s completion', async fieldName => {
  const { viewer, doc, owner } = await startLayoutFixture();
  const a = fieldName === 'Data' ? '{"name":"A"}' : ['name'];
  const b = fieldName === 'Data' ? '{"name":"B"}' : ['order.id'];
  owner.userData.realvirtual.MUData = { [fieldName]: a };
  const gate = deferredWrite();
  const applied = deferredWrite();
  const transaction = vi.fn(async (label: string, fn: () => Promise<void>) => {
    await doc.withTransaction(label, fn);
    applied.resolve();
    await gate.promise;
  });
  setActiveEditTarget({ available: true, documentKey: doc, withTransaction: transaction, setField: vi.fn(), unsetField: vi.fn() } as EditTarget);
  const f = mount('', { nodePath: 'Cell/Layout', viewer, fieldName, value: a, onEdit: next => ({ ok: true,
    done: doc.setFieldAwaited('Cell/Layout', 'MUData', fieldName, next, a) }) });
  const control = () => screen.getByRole(fieldName === 'Data' ? 'textbox' : 'combobox',
    { name: fieldName === 'Data' ? 'Data.name' : 'LabelPaths 1' }) as HTMLInputElement;
  try {
    fireEvent.change(control(), { target: { value: fieldName === 'Data' ? 'B' : 'order.id' } });
    click(`Apply ${fieldName}`);
    await act(async () => { await applied.promise; });
    expect(owner.userData.realvirtual.MUData[fieldName]).toEqual(b);
    expect(control().disabled).toBe(true);
    await act(async () => { await doc.undo(); });
    f.update({ value: owner.userData.realvirtual.MUData[fieldName] });
    expect(owner.userData.realvirtual.MUData[fieldName]).toEqual(a);
    await act(async () => { gate.resolve(); });
    await waitFor(() => expect(control().disabled).toBe(false));
    expect(control().value).toBe(fieldName === 'Data' ? 'A' : 'name');
    expect(structuredDraftCount(doc)).toBe(0); expect(doc.ops).toHaveLength(0);
    if (fieldName === 'Data') {
      change('New value name', 'added'); click('Add value');
      await act(async () => { click('Apply Data'); });
      expect(JSON.parse(owner.userData.realvirtual.MUData.Data)).toEqual({ name: 'A', added: '' });
    }
  } finally { f.unmount(); doc.dispose(); }
});

it('locks inline and expanded Monaco while applying and allows the same text again after intervening undo', async () => {
  localStorage.setItem(JSON_EDITOR_LS_KEY, '1');
  const monaco = await loadJsonMonaco();
  const { viewer, doc, owner } = await startLayoutFixture();
  owner.userData.realvirtual.MUData = { Data: '{"name":"A"}' };
  let gate = deferredWrite();
  let applied = deferredWrite();
  setActiveEditTarget({ available: true, documentKey: doc, setField: vi.fn(), unsetField: vi.fn(),
    withTransaction: async (label, fn) => {
      const completion = gate, written = applied;
      await doc.withTransaction(label, fn); written.resolve(); await completion.promise;
    },
  });
  const writes = vi.fn((next: unknown) => ({ ok: true,
    done: doc.setFieldAwaited('Cell/Layout', 'MUData', 'Data', next, owner.userData.realvirtual.MUData.Data) }));
  // "Expand editor" is `ui.panel.toggle {panelId:'json-editor'}` (plan-2578 P4): the command registry
  // builds its context from the attached viewer, as the app attaches its own at boot; without one
  // the toggle is refused ("no viewer") and the expand window never opens (plan-2578 fix 8).
  commandRegistry.attachViewer(viewer);
  const f = mount('{"name":"A"}', { nodePath: 'Cell/Layout', viewer, onEdit: writes });
  try {
    click('JSON');
    const editors = () => monaco.editor.getEditors().filter(editor => editor.getModel()?.uri.authority === 'mudata.data');
    await waitFor(() => expect(editors()).toHaveLength(1));
    const model = editors()[0].getModel()!;
    await act(async () => { model.setValue('{"name":"B"}'); });
    click('Expand editor');
    await waitFor(() => expect(editors()).toHaveLength(2));
    click('Apply Data');
    await act(async () => { await applied.promise; });
    for (const editor of editors()) expect(editor.getOption(monaco.editor.EditorOption.readOnly)).toBe(true);
    expect((screen.getByRole('button', { name: 'Apply Data' }) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { await doc.undo(); gate.resolve(); });
    await waitFor(() => expect(model.getValue()).toBe('{"name":"A"}'));
    for (const editor of editors()) expect(editor.getOption(monaco.editor.EditorOption.readOnly)).toBe(false);
    expect(structuredDraftCount(doc)).toBe(0);
    gate = deferredWrite(); applied = deferredWrite();
    await act(async () => { model.setValue('{"name":"B"}'); });
    editors()[0].focus();
    await act(async () => { await userEvent.keyboard('{Control>}{Enter}{/Control}'); });
    await act(async () => { await applied.promise; gate.resolve(); });
    await waitFor(() => expect(structuredDraftCount(doc)).toBe(0));
    expect(writes).toHaveBeenCalledTimes(2); expect(doc.ops).toHaveLength(1);
    expect(owner.userData.realvirtual.MUData.Data).toBe('{"name":"B"}');
  } finally { f.unmount(); doc.dispose(); commandRegistry.attachViewer(undefined); }
}, 60_000);

it.each(['Data', 'LabelPaths'] as const)('preserves a refused %s draft and reports a concurrent document change', async fieldName => {
  const { viewer, doc, owner } = await startLayoutFixture();
  const a = fieldName === 'Data' ? '{"name":"A"}' : ['name'];
  const c = fieldName === 'Data' ? '{"name":"C"}' : ['external'];
  owner.userData.realvirtual.MUData = { [fieldName]: a };
  const gate = deferredWrite();
  setActiveEditTarget({ available: true, documentKey: doc, setField: vi.fn(), unsetField: vi.fn(),
    withTransaction: async (label, fn) => { await gate.promise; await doc.withTransaction(label, fn); },
  });
  const writes = vi.fn();
  const f = mount('', { nodePath: 'Cell/Layout', viewer, fieldName, value: a, onEdit: writes });
  const control = () => screen.getByRole(fieldName === 'Data' ? 'textbox' : 'combobox',
    { name: fieldName === 'Data' ? 'Data.name' : 'LabelPaths 1' }) as HTMLInputElement;
  try {
    fireEvent.change(control(), { target: { value: fieldName === 'Data' ? 'B' : 'order.id' } });
    click(`Apply ${fieldName}`);
    await act(async () => { await doc.setFieldAwaited('Cell/Layout', 'MUData', fieldName, c, a); });
    f.update({ value: c });
    expect(control().disabled).toBe(true);
    await act(async () => { gate.reject(new Error('Concurrent refusal')); });
    await waitFor(() => expect(control().disabled).toBe(false));
    expect(owner.userData.realvirtual.MUData[fieldName]).toEqual(c);
    expect(control().value).toBe(fieldName === 'Data' ? 'B' : 'order.id');
    expect(screen.getByText(/stored value changed/)).toBeTruthy();
    expect(screen.getByText(/Concurrent refusal/)).toBeTruthy();
    expect(structuredDraftCount(doc)).toBe(1); expect(writes).not.toHaveBeenCalled();
    click('Reload');
    expect(control().value).toBe(fieldName === 'Data' ? 'C' : 'external');
    expect(structuredDraftCount(doc)).toBe(0);
    expect(screen.queryByText(/stored value changed/)).toBeNull();
  } finally { f.unmount(); doc.dispose(); }
});
