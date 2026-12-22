// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { startLayoutFixture } from './helpers/start-layout-fixture';
import { forceCompactViewport } from './helpers/compact-viewport';
import { INSPECTOR_MIN_WIDTH } from '../src/core/hmi/layout-constants';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { PropertyInspector } from '../src/core/hmi/rv-property-inspector';
import { loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { loadRuleAdapters } from '../src/core/hmi/rv-inspector-adapters';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { getActiveAssetContext, setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { registerMUDataFieldRenderers } from '../src/core/hmi/rv-mu-data-field-renderers';
import { stationPathAdmission } from '../src/core/hmi/rv-mu-data-station-target';
import { JSON_EDITOR_LS_KEY } from '../src/core/engine/rv-dev-load-flags';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { ensureDescriptions } from '../src/core/engine/rv-component-schema-info';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { toStoredMapping } from '../src/core/engine/rv-signal-mapping-address';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import type { SignalMapping } from '../src/plugins/layout-planner/rv-layout-store';
import { resetJsonFieldRegistryForTest } from '../src/core/hmi/json-editor/rv-json-field-context';
import '../src/core/engine/rv-mu-data';
import { RVMUDataWriter } from '../src/core/engine/rv-mu-data-writer';
import { RVBarcodeReader } from '../src/core/engine/rv-barcode-reader';

function loadInspectorModules() {
  return Promise.all([
    loadFieldGroups(), loadRuleAdapters(), ensureUiMeta(), ensureDescriptions(),
    import('../src/core/hmi/rv-mu-data-json-fields'),
    import('../src/core/hmi/ReferencePickerRow'),
    import('../src/core/hmi/rv-connections-section'),
  ]);
}
// Resolve cold imports outside the per-test limit; act below commits their lazy consumers.
await loadInspectorModules();

const releases: (() => void)[] = [];
afterEach(() => { cleanup(); setActiveEditTarget(null); resetJsonFieldRegistryForTest(); releases.splice(0).reverse().forEach(off => off()); vi.restoreAllMocks(); });
const path = 'Cell/Target';
const kinds = ['Int', 'Float', 'Bool', 'Text'];
const template = {
  Data: '{"order":{"qty":3,"price":1.5,"ok":true,"id":"A-1001","route":["weld","test"]},"plain":true}',
};

/** Same document/plugin/provider path as mu-data-json-inspector.test.tsx. */
async function inspector(type = 'MUDataWriter', data: Record<string, unknown> = {}, other?: Record<string, unknown>, bound = false, declaration = template) {
  const saved = new Map(['rv-inspector-consumed-only', 'rv-inspector-width', 'rv-inspector-detached', JSON_EDITOR_LS_KEY]
    .map(key => [key, localStorage.getItem(key)]));
  const previousAsset = getActiveAssetContext();
  releases.push(() => {
    setActiveAssetContext(previousAsset);
    for (const [key, value] of saved) { if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value); }
  });
  localStorage.setItem('rv-inspector-consumed-only', 'true'); localStorage.setItem(JSON_EDITOR_LS_KEY, '0');
  localStorage.setItem('rv-inspector-detached', 'false');
  const f = await startLayoutFixture(); releases.push(() => f.doc.dispose());
  f.owner.userData.realvirtual = { MUData: declaration, ...(other ? { MUData_2: other } : {}) };
  f.target.userData.realvirtual = { [type]: { Field: 'order.qty', ...data } };
  if (bound) {
    const registry = f.viewer.registry!;
    // The GLB's unnamed scene adds a leading slash to canonical registry paths.
    const stationPath = registry.getPathForNode(f.target)!;
    const signalPath = registry.getPathForNode(f.owner)!;
    const signalType = type === 'MUDataWriter' ? 'PLCOutputBool' : 'PLCInputBool';
    const field = type === 'MUDataWriter' ? 'ValueBool' : 'DataBool';
    f.owner.userData.realvirtual[signalType] = { Name: 'ForeignBool' };
    registry.register(signalType, signalPath, { node: f.owner, signalName: 'ForeignBool' });
    const store = new SignalStore(); store.register('ForeignBool', signalPath, false, signalType);
    f.viewer.signalStore = store;
    const station = type === 'MUDataWriter' ? new RVMUDataWriter(f.target) : new RVBarcodeReader(f.target);
    registry.register(type, stationPath, station);
    station.init({ registry, signalStore: store, root: f.viewer.currentModelRoot,
      expectSceneReady: true } as ComponentContext);
    const manager = new SignalBindingManager(store, registry);
    releases.push(() => { manager.dispose(); station.dispose(); });
    f.viewer.signalBindingManager = manager;
    const mappings: SignalMapping[] = [{ kind: type === 'MUDataWriter' ? 'direct-property' : 'direct-feedback',
      componentPath: '.', componentType: type, slot: field, sourceKind: 'internal', signal: 'ForeignBool',
      direction: type === 'MUDataWriter' ? 'plcOutput' : 'plcInput', enabled: true }];
    expect(manager.getElementSlots(stationPath, f.target, 'own')).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: mappings[0].kind, componentPath: '.', componentType: type, slot: field }),
    ]));
    expect(manager.applyMappings(stationPath, f.target, mappings)).toHaveLength(1);
    expect(manager.getUnresolvedMappings(stationPath)).toEqual([]);
    expect(manager.getBindingLiveness(stationPath, field, '.')).toBe('live');
    f.target.userData.realvirtual.SignalLinks = { Mappings: mappings.map(mapping => toStoredMapping(mapping, f.target, registry, store)) };
  }
  const editor = new RvExtrasEditorPlugin(); Object.assign(editor, { _viewer: f.viewer });
  Object.assign(f.viewer, {
    getPlugin: (id: string) => id === 'rv-extras-editor' ? editor : undefined,
    bakeRegistry: { revision: 0 }, modes: modeManagerDouble({ activeMode: 'editor' }), features: new FeatureLoader(f.viewer),
    behaviors: { getActiveBinds: () => [] },
  });
  setActiveAssetContext({ viewer: f.viewer, doc: f.doc });
  const writes = vi.fn((...args: Parameters<EditTarget['setField']>) => f.doc.setFieldAwaited(...args));
  setActiveEditTarget({ available: true, documentKey: f.doc, persistsTo: 'asset', setField: writes, unsetField: vi.fn(),
    setFieldAsync: writes, withTransaction: (label, fn) => f.doc.withTransaction(label, fn),
  } as EditTarget);
  persistCollapsed('rv-inspector-section-collapsed', `${path}:${type}`, false);
  for (const group of ['Data', 'Signals', 'Trigger']) persistCollapsed('rv-inspector-group-collapsed', `${type}:${group}`, false);
  registerMUDataFieldRenderers();
  editor.setInspectorWidth(INSPECTOR_MIN_WIDTH); editor.selectNode(path, true);
  const view = render(<RVViewerProvider value={f.viewer}><PropertyInspector viewer={f.viewer} /></RVViewerProvider>);
  await act(async () => { await loadInspectorModules(); });
  expect(screen.getByRole('button', { name: type, expanded: true })).toBeTruthy();
  expect(screen.getByLabelText('Field')).toBeTruthy();
  expect(view.container.querySelector('[data-rules-ready="true"]')).not.toBeNull();
  return { ...f, ...view, writes, editor, read: () => f.target.userData.realvirtual[type] };
}

function enumControl(field: string) {
  const row = document.querySelector<HTMLElement>(`[data-field="${field}"]`);
  return row ? within(row).getByRole('combobox') : null;
}
async function choose(field: string, value: string) {
  const control = enumControl(field);
  expect(control).not.toBeNull();
  fireEvent.mouseDown(control!);
  await act(async () => {
    fireEvent.click(screen.getByRole('option', { name: option => option === value }));
    // TextAs can mount the lazy JSON Constant editor for the first time.
    await loadInspectorModules();
  });
}
async function changePath(value: string) {
  fireEvent.change(screen.getByLabelText('Field'), { target: { value } });
  fireEvent.keyDown(screen.getByLabelText('Field'), { key: 'Enter' });
}
function slots(prefix: string, expected: string[]) {
  for (const kind of kinds) expect(!!screen.queryByText(`${prefix}${kind}`), `${prefix}${kind}`).toBe(expected.includes(kind));
}

it('switches actual Writer fields, TextAs and slots for every Source, including SimTime', async () => {
  const f = await inspector();
  expect(screen.getByLabelText('Constant')).toBeTruthy();
  expect(enumControl('TextAs')?.textContent).toBe('Text');
  slots('Value', []);
  for (const source of ['Signal', 'Counter', 'Pattern', 'SimTime', 'Constant']) {
    await choose('Source', source);
    await waitFor(() => expect(f.read().Source).toBe(source));
    await waitFor(() => {
      expect(!!screen.queryByLabelText('Constant')).toBe(source === 'Constant');
      expect(!!f.container.querySelector('[data-field="Pattern"]')).toBe(source === 'Pattern');
      expect(!!screen.queryByLabelText('CounterStart')).toBe(source === 'Counter' || source === 'Pattern');
      expect(!!enumControl('TextAs')).toBe(source === 'Constant' || source === 'Signal');
      slots('Value', source === 'Signal' ? ['Int', 'Float'] : []);
    });
  }
});

it.each([
  ['order.qty', ['Int', 'Float']], ['order.price', ['Int', 'Float']], ['order.ok', ['Bool']], ['order.id', ['Text']],
  ['order', ['Text']], ['order.route', ['Text']], ['plain', ['Bool']],
] as const)('filters Writer slots for %s using the runtime kind resolver', async (field, expected) => {
  await inspector('MUDataWriter', { Field: field, Source: 'Signal' });
  slots('Value', [...expected]);
  expect(screen.queryByText('Bind exactly one value signal')).toBeNull();
});

it.each([
  ['order.qty', ['Int', 'Float']], ['order.price', ['Int', 'Float']], ['order.ok', ['Bool']],
  ['order.id', ['Text']], ['order', ['Text']], ['new.path', kinds],
] as const)('filters Reader slots for %s and retains both integer outputs', async (field, expected) => {
  await inspector('BarcodeReader', { Field: field }); slots('Data', [...expected]);
});

it.each(['BarcodeReader', 'MUDataWriter'])('offers schema-free numeric slots for %s', async type => {
  await inspector(type, { Field: 'order.qty', Source: 'Signal' }, undefined, false,
    { Data: '{"order":{"qty":3}}' });
  // A number known only from its value takes either numeric signal, for readers and writers alike (plan-2486).
  slots(type === 'BarcodeReader' ? 'Data' : 'Value', ['Int', 'Float']);
});

it('keeps both Reader numeric slots when one agreeing template has no numeric declaration', async () => {
  await inspector('BarcodeReader', { Field: 'order.price' }, { Data: '{"order":{"price":3}}' });
  slots('Data', ['Int', 'Float']);
});

it.each(['new.path', 'order.qty'])('offers all slots and the unknown-type hint for %s', async field => {
  await inspector('MUDataWriter', { Field: field, Source: 'Signal' },
    field === 'order.qty' ? { Data: '{"order":{"qty":true}}' } : undefined);
  expect(screen.getByText('Bind exactly one value signal')).toBeTruthy(); slots('Value', kinds);
});

it.each(['MUDataWriter', 'BarcodeReader'])('uses numbered legacy declarations beside an unrelated template for %s', async type => {
  await inspector(type, { Field: 'Serial', Source: 'Signal', TextAs: 'Json' }, {
    Fields: [{ Name: 'Serial', Type: 'Text' }], Data: '{"Serial":false}',
  });
  slots(type === 'MUDataWriter' ? 'Value' : 'Data', ['Text']);
  expect(screen.queryByText('Bind exactly one value signal')).toBeNull();
});

it.each(['MUDataWriter', 'BarcodeReader'])('preserves an authored foreign slot for %s', async type => {
  const prefix = type === 'MUDataWriter' ? 'Value' : 'Data';
  const f = await inspector(type, { Source: 'Signal' }, undefined, true);
  // A direct mapping need not populate the authored ValueBool/DataBool property.
  expect(f.read()[`${prefix}Bool`] ?? null).toBeNull();
  expect(f.viewer.signalBindingManager!.getBindingLiveness(f.viewer.registry!.getPathForNode(f.target)!, `${prefix}Bool`, '.')).toBe('live');
  expect(screen.getByLabelText(`unbind ${prefix}Bool`)).toBeTruthy();
  slots(prefix, ['Int', 'Float', 'Bool']);
  if (type === 'MUDataWriter') {
    await choose('Source', 'SimTime');
    await waitFor(() => slots(prefix, ['Bool']));
  }
});

it.each([
  ['non-finite number', '1e999', /finite/],
  ['long scalar text', JSON.stringify('x'.repeat(257)), /text length.*256/i],
  ['deep subtree', '{"a":{"b":{"c":{"d":{"e":{"f":{"g":{"h":1}}}}}}}}', /depth.*8/i],
  ['long list', JSON.stringify(Array(257).fill(0)), /list length.*256/i],
  ['large value', JSON.stringify(Array(17).fill('x'.repeat(256))), /4096.*bytes/i],
] as const)('refuses a JSON Constant with %s in the actual PropertyInspector', async (_name, text, reason) => {
  const f = await inspector('MUDataWriter', { Field: 'new.path', TextAs: 'Json', Constant: '{}' });
  const input = screen.getByLabelText('Constant (JSON)');
  fireEvent.change(input, { target: { value: text } });
  expect(screen.getAllByRole('alert').some(alert => reason.test(alert.textContent ?? ''))).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Apply Constant' }));
  expect(f.read().Constant).toBe('{}'); expect(f.writes).not.toHaveBeenCalled(); expect(f.doc.ops).toHaveLength(0);
  const { jsonConstantAdmission } = await import('../src/core/hmi/rv-mu-data-json-fields');
  expect(jsonConstantAdmission(text, 'new.path')).toMatchObject({ ok: false, reason: expect.stringMatching(reason) });
});

it('revalidates a stored JSON Constant when Field consumes the remaining depth', async () => {
  const Constant = '{"leaf":1}';
  const f = await inspector('MUDataWriter', { Field: 'a.b.c.d.e.f.g', TextAs: 'Json', Constant });
  expect(screen.getByLabelText('Constant (JSON)')).toBeTruthy();
  expect(screen.queryAllByRole('alert')).toHaveLength(0);
  await changePath('a.b.c.d.e.f.g.h');
  await waitFor(() => expect(f.read().Field).toBe('a.b.c.d.e.f.g.h'));
  await waitFor(() => expect(screen.getAllByRole('alert').some(alert => /depth.*8/i.test(alert.textContent ?? ''))).toBe(true));
  expect(f.read().Constant).toBe(Constant); expect(f.doc.ops).toHaveLength(1);
  await changePath('a.b.c.d.e.f.g');
  await waitFor(() => expect(screen.queryAllByRole('alert')).toHaveLength(0));
});

it('counts destination depth when refusing a JSON Constant draft before Apply', async () => {
  const f = await inspector('MUDataWriter', { Field: 'a.b.c.d.e.f.g.h', TextAs: 'Json', Constant: '{}' });
  const input = screen.getByLabelText('Constant (JSON)');
  fireEvent.change(input, { target: { value: '{"leaf":1}' } });
  expect(screen.getAllByRole('alert').some(alert => /depth.*8/i.test(alert.textContent ?? ''))).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Apply Constant' }));
  expect(f.read().Constant).toBe('{}'); expect(f.writes).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '1' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Apply Constant' })); });
  await waitFor(() => expect(f.read().Constant).toBe('1')); expect(f.doc.ops).toHaveLength(1);
});

it('keeps a known Text target ahead of TextAs=Json', async () => {
  const f = await inspector('MUDataWriter', { Field: 'order.id', Constant: 'plain text', TextAs: 'Json' });
  expect((screen.getByLabelText('Constant') as HTMLInputElement).value).toBe('plain text');
  expect(screen.queryByRole('button', { name: 'Apply Constant' })).toBeNull();
  expect(f.writes).not.toHaveBeenCalled();
});

it('refreshes slot types after an authored template Data change', async () => {
  const f = await inspector('MUDataWriter', { Source: 'Signal' }); slots('Value', ['Int', 'Float']);
  await act(async () => {
    await f.doc.setFieldAwaited('Cell/Layout', 'MUData', 'Data',
      '{"order":{"qty":true}}', template.Data);
  });
  await waitFor(() => slots('Value', ['Bool']));
});

it('offers legacy and nested Data paths, rejects invalid input and accepts a free path', async () => {
  const f = await inspector('MUDataWriter', { Source: 'Signal' }, { Fields: [{ Name: 'Legacy', Type: 'Text' }] });
  const options = [...f.container.querySelectorAll('datalist option')].map(option => option.getAttribute('value'));
  expect(options).toEqual(expect.arrayContaining(['Legacy', 'order', 'plain', 'order.qty', 'order.route[0]']));
  for (const field of ['order..qty', 'order[-1]', 'order.constructor', '']) {
    await changePath(field);
    expect(stationPathAdmission(field)).toMatchObject({ ok: false, reason: expect.any(String) });
    expect(screen.getAllByRole('alert').some(alert => alert.textContent === stationPathAdmission(field).reason)).toBe(true);
    expect(f.read().Field).toBe('order.qty'); expect(f.writes).not.toHaveBeenCalled();
  }
  await changePath('free.items[0].id');
  await waitFor(() => expect(f.read().Field).toBe('free.items[0].id'));
  await screen.findByText('Bind exactly one value signal'); slots('Value', kinds);
});

it('uses number, switch and text Constant editors for the resolved target kind', async () => {
  const f = await inspector('MUDataWriter', { Constant: '3' });
  expect((screen.getByLabelText('Constant') as HTMLInputElement).type).toBe('text');
  fireEvent.change(screen.getByLabelText('Constant'), { target: { value: '3.5' } });
  fireEvent.blur(screen.getByLabelText('Constant'));
  await waitFor(() => expect(f.read().Constant).toBe('3.5'));
  fireEvent.change(screen.getByLabelText('Constant'), { target: { value: '4' } });
  fireEvent.blur(screen.getByLabelText('Constant'));
  await waitFor(() => expect(f.read().Constant).toBe('4'));
  await changePath('order.ok');
  await waitFor(() => expect(f.read().Field).toBe('order.ok'));
  // Repair the now-invalid numeric constant without coercing it to false.
  fireEvent.change(screen.getByLabelText('Constant'), { target: { value: 'true' } });
  fireEvent.blur(screen.getByLabelText('Constant'));
  await waitFor(() => expect((screen.getByLabelText('Constant') as HTMLInputElement).type).toBe('checkbox'));
  await changePath('order.id');
  await waitFor(() => expect((screen.getByLabelText('Constant') as HTMLInputElement).type).toBe('text'));
  fireEvent.change(screen.getByLabelText('Constant'), { target: { value: 'A-1002' } });
  fireEvent.blur(screen.getByLabelText('Constant'));
  await waitFor(() => expect(f.read().Constant).toBe('A-1002'));
});

it('blocks invalid JSON at Apply, commits valid JSON through the row, and fits the minimum inspector width', async () => {
  releases.push(forceCompactViewport(false));
  const f = await inspector('MUDataWriter', { Field: 'new.payload', Constant: '{"old":true}' });
  await choose('TextAs', 'Json');
  await waitFor(() => expect(f.doc.ops).toHaveLength(1));
  expect(f.read().TextAs).toBe('Json');
  const input = screen.getByRole('textbox', { name: 'Constant (JSON)' });
  const apply = () => screen.getByRole('button', { name: 'Apply Constant' }) as HTMLButtonElement;
  fireEvent.change(input, { target: { value: '{"broken":' } });
  expect(apply().disabled).toBe(true);
  fireEvent.click(apply());
  expect(screen.getAllByRole('alert').some(alert => /valid JSON/.test(alert.textContent ?? ''))).toBe(true);
  expect(f.read().Constant).toBe('{"old":true}');
  expect(f.doc.ops).toHaveLength(1);
  const before = f.writes.mock.calls.length;
  fireEvent.change(input, { target: { value: '{"route":["weld","test"]}' } });
  await act(async () => { fireEvent.click(apply()); });
  await waitFor(() => expect(f.read().Constant).toBe('{"route":["weld","test"]}'));
  expect(f.writes.mock.calls.length).toBe(before + 1);
  await waitFor(() => expect(f.doc.ops).toHaveLength(2)); // TextAs plus one explicit Apply.
  const field = screen.getByLabelText('Constant field');
  expect(field.clientWidth).toBeGreaterThan(0);
  expect(field.scrollWidth).toBeLessThanOrEqual(field.clientWidth);
  const panel = field.closest<HTMLElement>('.rv-scroll')!;
  expect(panel).not.toBeNull();
  expect(panel.clientWidth).toBeGreaterThan(0);
  expect(panel.getBoundingClientRect().width).toBe(INSPECTOR_MIN_WIDTH);
  expect(panel.scrollWidth).toBeLessThanOrEqual(panel.clientWidth);
  await act(async () => { await f.doc.undo(); });
  expect(f.read().Constant).toBe('{"old":true}');
  expect(f.read().TextAs).toBe('Json');
  expect(f.doc.ops).toHaveLength(1);
  await act(async () => { await f.doc.undo(); });
  expect(f.read().TextAs).toBeUndefined();
  expect(f.doc.ops).toHaveLength(0);
  await act(async () => { await f.doc.redo(); });
  expect(f.read().TextAs).toBe('Json');
  expect(f.read().Constant).toBe('{"old":true}');
  expect(f.doc.ops).toHaveLength(1);
  await act(async () => { await f.doc.redo(); });
  expect(f.read().Constant).toBe('{"route":["weld","test"]}');
  expect(f.doc.ops).toHaveLength(2);
});
