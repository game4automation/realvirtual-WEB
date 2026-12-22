// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Vector3 } from 'three';
import { RVSource } from '../src/core/engine/rv-source';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { MUDataStore } from '../src/core/engine/rv-mu-data';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVLoadStack } from '../src/core/engine/rv-load-stack';
import { LoadStackTemplateView } from '../src/core/engine/rv-load-stack-view';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { RVViewer } from '../src/core/rv-viewer';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { MUDataJson } from '../src/core/engine/rv-mu-data-doc-types';
import LoadStackSummary from '../src/core/hmi/rv-load-stack-summary';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { loadSet, persistCollapsed } from '../src/core/hmi/collapse';
import { LoadStackPlugin } from '../src/features/load-stack.body';
import { registerInspectorSection } from '../src/core/hmi/rv-inspector-section-registry';
import { sectionContentRegistry } from '../src/core/hmi/rv-section-content-registry';
import { MUDataInspectorSection } from '../src/core/hmi/MUDataInspectorSection';
import { PropertyInspector } from '../src/core/hmi/rv-property-inspector';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';

const releases: (() => void)[] = [];
beforeEach(() => {
  for (const key of ['rv-inspector-section-collapsed', 'rv-inspector-group-collapsed']) {
    const previous = new Set(loadSet(key));
    const stored = localStorage.getItem(key);
    releases.push(() => {
      const current = loadSet(key); current.clear(); previous.forEach(value => current.add(value));
      if (stored === null) localStorage.removeItem(key); else localStorage.setItem(key, stored);
    });
  }
});
afterEach(() => {
  cleanup(); setActiveAssetContext(null);
  releases.splice(0).reverse().forEach(off => off()); vi.restoreAllMocks();
});

function fixture(document: MUDataJson = { sku: 'A', qty: 4 }, live = true) {
  const node = new Object3D(); node.name = 'Pallet';
  node.userData.realvirtual = { MUData: { Fields: [], Data: '{"sku":"A","qty":2}' } };
  const config = new RVLoadStack(node);
  config.Rows = 2; config.Columns = 2; config.MaxCount = 12;
  config.Colors = [{ Key: 'A', Color: '#ffffff' }, { Key: 'B', Color: '#9fd8f5' }];
  config.DefaultColor = '#b5895a';
  node.userData.realvirtual.MU = {};
  node.userData.realvirtual.LoadStack = config.getQueryState();
  const registry = new NodeRegistry(); registry.registerNode('Pallet', node);
  registry.register('LoadStack', 'Pallet', config);
  const mu = new RVMovingUnit(node, '', new Vector3(.4, .144, .6)); mu.preplaced = true;
  const store = new MUDataStore();
  if (live) store.initialize(mu.id, { Fields: [], Data: JSON.stringify(document) });
  const events = new EventEmitter<ViewerEvents>();
  const dataPlugin = { handle: { active: true, store } };
  const viewer = { registry, transportManager: { mus: live ? [mu] : [] },
    getPlugin: (id: string) => id === 'mu-data-runtime' ? dataPlugin : undefined,
    on: events.on.bind(events),
  } as unknown as RVViewer;
  const props = { nodePath: 'Pallet', componentType: 'LoadStack', viewer, readOnly: true, data: {} };
  releases.push(() => { store.clear(); config.dispose(); mu.dispose(); });
  return { node, config, registry, mu, store, events, viewer, props };
}
function installInspector(f: ReturnType<typeof fixture>) {
  releases.push(registerInspectorSection(f.viewer, ({ node }) => <MUDataInspectorSection node={node}
    store={f.store} eachMU={visit => f.viewer.transportManager!.mus.forEach(visit)} />, { runtimeCopy: true }));
  const plugin = new LoadStackPlugin();
  plugin.init(f.viewer, { events: f.viewer, muData: { active: true, onChange: () => () => {} } } as unknown as PluginContext);
  releases.push(() => plugin.dispose());
  return plugin;
}
function mountInspector(f: ReturnType<typeof fixture>, node = f.node) {
  const editor = new RvExtrasEditorPlugin();
  Object.assign(editor, { _viewer: f.viewer });
  const getPlugin = f.viewer.getPlugin.bind(f.viewer);
  Object.assign(f.viewer, {
    getPlugin: (id: string) => id === 'rv-extras-editor' ? editor : getPlugin(id),
    bakeRegistry: { revision: 0 }, modes: modeManagerDouble({ activeMode: 'hmi' }),
    features: new FeatureLoader(f.viewer), signalStore: null,
    leftPanelManager: new LeftPanelManager(),
    emit: f.events.emit.bind(f.events), markRenderDirty() {}, markShadowsDirty() {},
  });
  editor.selectObject(node, true);
  return { ...render(<RVViewerProvider value={f.viewer}><PropertyInspector viewer={f.viewer} /></RVViewerProvider>), editor };
}
const region = () => screen.getByRole('region', { name: 'Load' });
const bar = () => screen.getByTestId('load-capacity-bar');
function segments() { return Array.from(bar().children) as HTMLElement[]; }

describe('LoadStack Load readout', () => {
  it('shows the selected carrier, layers and white article color read-only, agreeing with the drawing', () => {
    const f = fixture();
    const set = vi.spyOn(f.store, 'set');
    const drawing = new LoadStackTemplateView(f.config, f.node);
    const mesh = drawing.createMesh(f.node); drawing.update(mesh, { sku: 'A', qty: 4 });
    releases.push(() => { mesh.removeFromParent(); mesh.dispose(); drawing.dispose(); });
    render(<LoadStackSummary {...f.props} />);
    expect(within(region()).getByText(`${mesh.count} of 12 · 1 of 3 layers`)).toBeTruthy();
    expect(within(region()).getByText('A × 4')).toBeTruthy();
    expect(screen.queryByText('Start data')).toBeNull();
    expect(segments()[0].getBoundingClientRect().width / bar().clientWidth).toBeCloseTo(1 / 3, 1);
    expect(getComputedStyle(segments()[0]).backgroundColor).toBe('rgb(255, 255, 255)');
    expect(getComputedStyle(segments()[0]).borderTopStyle).toBe('solid');
    expect(region().querySelector('input,button,select,textarea,[contenteditable="true"]')).toBeNull();
    fireEvent.keyDown(within(region()).getByText('A × 4'), { key: 'Enter' });
    expect(set).not.toHaveBeenCalled();
  });

  it('retains mixed article runs and their colors, with totals in first-appearance order', () => {
    const f = fixture({ items: [{ sku: 'B', qty: 1 }, { sku: 'A', qty: 2 }, { sku: 'B', qty: 1 }] });
    render(<LoadStackSummary {...f.props} />);
    expect(region().textContent).toContain('B × 2A × 2');
    expect(segments().map(segment => getComputedStyle(segment).backgroundColor))
      .toEqual(['rgb(159, 216, 245)', 'rgb(255, 255, 255)', 'rgb(159, 216, 245)']);
    expect(segments().map(segment => segment.getBoundingClientRect().width / bar().clientWidth))
      .toEqual(expect.arrayContaining([expect.closeTo(1 / 12, 1), expect.closeTo(2 / 12, 1)]));
  });

  it('reports the full data demand beyond MaxCount, including later mixed entries', () => {
    const f = fixture({ items: [{ sku: 'A', qty: 10 }, { sku: 'B', qty: 5 }, { sku: 'A', qty: 3 }] });
    render(<LoadStackSummary {...f.props} />);
    expect(screen.getByText('12 of 12 · 3 of 3 layers')).toBeTruthy();
    expect(screen.getByText('18 cartons in the data, 12 drawn')).toBeTruthy();
    expect(screen.getByText('A × 10')).toBeTruthy(); expect(screen.getByText('B × 2')).toBeTruthy();
  });

  it.each<MUDataJson>([{ qty: 0 }, { items: [] }])('shows a valid empty pallet without a warning: %j', data => {
    const f = fixture(data); render(<LoadStackSummary {...f.props} />);
    expect(screen.getByText('0 of 12 · 0 of 3 layers')).toBeTruthy();
    expect(screen.getByText('None')).toBeTruthy(); expect(segments()).toHaveLength(0);
    expect(region().textContent).not.toContain('no quantity');
    expect(region().textContent).not.toContain('cartons in the data');
  });

  it.each(['missing.qty', 'qty..broken'])('reports a path with no numeric quantity: %s', path => {
    const f = fixture(); f.config.CountPath = path;
    render(<LoadStackSummary {...f.props} />);
    expect(screen.getByText(`no quantity at ${path}`)).toBeTruthy();
    expect(screen.getByText('0 of 12 · 0 of 3 layers')).toBeTruthy();
  });

  it.each<MUDataJson>([{ qty: 2 }, { sku: '', qty: 2 }, { sku: 'unknown', qty: 2 }])('labels missing/unknown keys as default with the fallback color: %j', data => {
    const f = fixture(data); render(<LoadStackSummary {...f.props} />);
    expect(screen.getByText('(default) × 2')).toBeTruthy();
    expect(getComputedStyle(segments()[0]).backgroundColor).toBe('rgb(181, 137, 90)');
  });

  it('updates on selected data and component changes without reselection, and releases subscriptions', () => {
    const f = fixture();
    const listeners = new Set<() => void>();
    const subscribe = f.config.subscribeChanges.bind(f.config);
    vi.spyOn(f.config, 'subscribeChanges').mockImplementation(cb => {
      const off = subscribe(cb); const released = vi.fn(off); listeners.add(released); return released;
    });
    const view = render(<LoadStackSummary {...f.props} />);
    act(() => { expect(f.store.set(f.mu.id, 'qty', 9)).toBe(true); });
    expect(screen.getByText('9 of 12 · 3 of 3 layers')).toBeTruthy();
    act(() => { f.config.MaxCount = 8; f.config.Colors[0].Color = '#123456'; f.config.reapplyConfig('MaxCount'); });
    expect(screen.getByText('8 of 8 · 2 of 2 layers')).toBeTruthy();
    expect(screen.getByText('9 cartons in the data, 8 drawn')).toBeTruthy();
    expect(getComputedStyle(segments()[0]).backgroundColor).toBe('rgb(18, 52, 86)');
    act(() => { f.config.CountPath = 'other'; f.config.reapplyConfig('CountPath'); });
    expect(screen.getByText('no quantity at other')).toBeTruthy();
    view.unmount(); for (const off of listeners) expect(off).toHaveBeenCalledOnce();
  });

  it('shows a template start document without live data, follows MUData edits, and disappears without MUData', () => {
    const f = fixture({}, false); render(<LoadStackSummary {...f.props} />);
    expect(screen.getByText('Start data')).toBeTruthy();
    expect(screen.getByText('2 of 12 · 1 of 3 layers')).toBeTruthy();
    act(() => {
      f.node.userData.realvirtual.MUData.Data = '{"sku":"B","qty":6}';
      f.events.emit('component-field-changed', { nodePath: 'Pallet', componentType: 'MUData', fieldName: 'Data' });
    });
    expect(screen.getByText('B × 6')).toBeTruthy();
    act(() => {
      delete f.node.userData.realvirtual.MUData;
      f.events.emit('component-field-changed', { nodePath: 'Pallet', componentType: 'MUData', fieldName: 'Data' });
    });
    expect(screen.queryByRole('region', { name: 'Load' })).toBeNull();
  });

  it('uses authored start data in the editor even when the node still has a live document', () => {
    const f = fixture(); setActiveAssetContext({ viewer: f.viewer, doc: {} as never });
    render(<LoadStackSummary {...f.props} data={f.config.getQueryState()} />);
    expect(screen.getByText('Start data')).toBeTruthy();
    expect(screen.getByText('2 of 12 · 1 of 3 layers')).toBeTruthy();
    act(() => { f.store.set(f.mu.id, 'qty', 9); });
    expect(screen.getByText('2 of 12 · 1 of 3 layers')).toBeTruthy();
  });

  it.each(['preplaced', 'editor', 'template'] as const)('puts one open Load section before MU/MUDATA and after existing MU DATA for %s, independent of component collapse', async mode => {
    const f = fixture({ sku: 'A', qty: 4 }, mode !== 'template');
    const plugin = installInspector(f); const type = 'LoadStack';
    if (mode !== 'preplaced') setActiveAssetContext({ viewer: f.viewer, doc: {} as never });
    const key = 'rv-inspector-section-collapsed';
    const loadKey = mode === 'preplaced' ? `runtime-mu:${f.mu.id}:Load` : 'Pallet:Load';
    persistCollapsed(key, loadKey, false);
    persistCollapsed(key, `runtime-mu:${f.mu.id}:MU DATA`, false);
    persistCollapsed(key, `Pallet:${type}`, true);
    persistCollapsed('rv-inspector-group-collapsed', `${type}:Stack`, false);
    const mount = () => mountInspector(f);
    const view = mount();
    const content = await screen.findByRole('region', { name: 'Load' });
    const load = screen.getByRole('button', { name: 'Load', expanded: true });
    if (mode === 'template') expect(screen.queryByRole('button', { name: 'MU DATA' })).toBeNull();
    else {
      const data = screen.getByRole('button', { name: 'MU DATA' });
      expect(data.compareDocumentPosition(load) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    for (const name of ['MU', 'MUData']) {
      expect(load.compareDocumentPosition(screen.getByRole('button', { name })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(screen.getByRole('button', { name: type, expanded: false })).toBeTruthy();
    expect(getComputedStyle(content).display).not.toBe('none');
    expect(screen.getAllByRole('region', { name: 'Load' })).toHaveLength(1);
    expect(within(content).getByText(mode === 'preplaced' ? '4 of 12 · 1 of 3 layers' : '2 of 12 · 1 of 3 layers')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: type, expanded: false }));
    expect(await screen.findByText('Max count')).toBeTruthy();
    expect(screen.getAllByRole('region', { name: 'Load' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: type, expanded: true }));
    expect(screen.getByRole('button', { name: type, expanded: false })).toBeTruthy();
    expect(screen.getAllByRole('region', { name: 'Load' })).toHaveLength(1);
    expect(getComputedStyle(content).display).not.toBe('none');
    fireEvent.keyDown(load, { key: ' ' });
    expect(screen.queryByRole('region', { name: 'Load' })).toBeNull();
    expect(loadSet(key).has(loadKey)).toBe(true);
    view.unmount();
    mount();
    const collapsed = screen.getByRole('button', { name: 'Load', expanded: false });
    expect(screen.queryByRole('region', { name: 'Load' })).toBeNull();
    fireEvent.keyDown(collapsed, { key: 'Enter' });
    expect(await screen.findByRole('region', { name: 'Load' })).toBeTruthy();
    expect(screen.getByRole('button', { name: type, expanded: false })).toBeTruthy();
    expect(sectionContentRegistry.get(type)).toBeUndefined();
    act(() => plugin.onDeactivate());
    expect(screen.queryByRole('region', { name: 'Load' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Load' })).toBeNull();
  });

  it('projects stripped Source clones through the registered extension and observes the template config', async () => {
    const f = fixture({}, false); installInspector(f);
    f.node.userData.realvirtual.LoadStack = f.config.getQueryState();
    f.node.userData.realvirtual.MU = {};
    const carrierMesh = new Mesh(new BoxGeometry(.8, .144, 1.2), new MeshBasicMaterial());
    f.node.add(carrierMesh);
    releases.push(() => { carrierMesh.geometry.dispose(); carrierMesh.material.dispose(); });
    const world = new Object3D(); world.add(f.node);
    const sourceNode = new Object3D(); sourceNode.name = 'Source'; world.add(sourceNode);
    const source = new RVSource(sourceNode); source.spawnParent = world; source.sourceIsTemplate = false;
    source.setTemplate(f.node);
    const clone = source.spawnMU();
    expect(clone).toBeTruthy(); expect(clone!.isInstanced).toBe(false);
    if (!clone || clone.isInstanced) throw new Error('Expected a clone');
    expect(clone.node.userData.realvirtual).toBeUndefined();
    expect(f.registry.getNode('unregistered-clone')).toBeNull();
    f.viewer.transportManager!.mus.push(clone);
    f.store.initialize(clone.id, { Fields: [], Data: '{"sku":"B","qty":7}' });
    releases.push(() => { clone.dispose(); source.dispose(); });
    const key = 'rv-inspector-section-collapsed';
    persistCollapsed(key, `runtime-mu:${clone.id}:Load`, false);
    persistCollapsed(key, `runtime-mu:${clone.id}:MU DATA`, false);
    persistCollapsed(key, ':LoadStack', true);
    persistCollapsed(key, 'Pallet:LoadStack', true);
    const view = mountInspector(f, clone.node);
    expect(await screen.findByText('7 of 12 · 2 of 3 layers')).toBeTruthy();
    const load = screen.getByRole('button', { name: 'Load', expanded: true });
    expect(screen.getByRole('button', { name: 'MU DATA' }).compareDocumentPosition(load)
      & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole('region', { name: 'Load' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'LoadStack' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'MU' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'MUData' })).toBeTruthy();
    expect(screen.getByText('Runtime copy · not saved')).toBeTruthy();
    expect(screen.getByText('B × 7')).toBeTruthy();
    act(() => { f.store.set(clone.id, 'qty', 3); });
    expect(screen.getByText('3 of 12 · 1 of 3 layers')).toBeTruthy();
    act(() => { f.config.MaxCount = 2; f.config.reapplyConfig('MaxCount'); });
    expect(screen.getByText('2 of 2 · 1 of 1 layers')).toBeTruthy();
    expect(screen.getByText('3 cartons in the data, 2 drawn')).toBeTruthy();
    expect(clone.node.userData.realvirtual).toBeUndefined();
    fireEvent.click(load);
    expect(screen.queryByRole('region', { name: 'Load' })).toBeNull();
    view.unmount();
    mountInspector(f, clone.node);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Load', expanded: false }), { key: 'Enter' });
    expect(await screen.findByRole('region', { name: 'Load' })).toBeTruthy();
    act(() => { f.store.clear(); clone.logicalLifecycleEnded = true; });
    expect(screen.queryByRole('region', { name: 'Load' })).toBeNull();
  });
});
