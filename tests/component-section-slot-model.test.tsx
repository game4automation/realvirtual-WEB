// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { Object3D } from 'three';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { registerMUDataFieldRenderers } from '../src/core/hmi/rv-mu-data-field-renderers';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { RVBarcodeReader } from '../src/core/engine/rv-barcode-reader';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import type { SignalMapping } from '../src/plugins/layout-planner/rv-layout-store';
import { createSignalBindingPersistence, syncNodeSignalBindingPersistence } from '../src/plugins/signal-bind/signal-binding-persistence';
import { getConnectSnapshot, subscribeConnectStore } from '../src/core/hmi/connect-state';
import { collectModelPlcSignals } from '../src/core/import/rv-model-plc-signals';
import { makeInlineSlotFixture } from './_inline-slot-fixture';

// Defer importActual until beforeAll: an async importOriginal mock factory
// deadlocks on persistence -> edit-target -> scene-store -> executors -> persistence.
vi.mock('../src/plugins/signal-bind/signal-binding-persistence', { spy: true });
vi.mock('../src/core/hmi/connect-state', { spy: true });
vi.mock('../src/core/import/rv-model-plc-signals', { spy: true });
// Unit badges have their own persistence adapters, outside the S6 slot model.
vi.mock('../src/plugins/signal-bind/unit-scale-badge', () => {
  const badges = new Map();
  return { useUnitScaleBadges: () => badges };
});
const subscriptions = { models: 0, mappings: 0, connect: 0, starts: 0 };

const ALL_SLOTS = ['Trigger', 'DataText', 'DataInt', 'DataFloat', 'DataBool', 'Busy', 'ReadOK', 'NoRead', 'ReadCount'];
const disposers: (() => void)[] = [];

beforeAll(async () => {
  // Autospies call through by default, but getMockImplementation() can be undefined.
  const persistence = await vi.importActual<typeof import('../src/plugins/signal-bind/signal-binding-persistence')>(
    '../src/plugins/signal-bind/signal-binding-persistence',
  );
  // Use the same module's WeakMaps for adapter reads and simulated document edits.
  vi.mocked(syncNodeSignalBindingPersistence).mockImplementation(persistence.syncNodeSignalBindingPersistence);
  vi.mocked(createSignalBindingPersistence).mockImplementation((...args) => {
    subscriptions.models++;
    const adapter = persistence.createSignalBindingPersistence(...args);
    return { ...adapter, subscribe: (listener: () => void) => {
      subscriptions.mappings++; subscriptions.starts++;
      const off = adapter.subscribe(listener);
      return () => { subscriptions.mappings--; off(); };
    } };
  });
  const connect = await vi.importActual<typeof import('../src/core/hmi/connect-state')>('../src/core/hmi/connect-state');
  // Snapshot reads and subscriptions must observe the same CONNECT store.
  vi.mocked(getConnectSnapshot).mockImplementation(connect.getConnectSnapshot);
  vi.mocked(subscribeConnectStore).mockImplementation((...args) => {
    subscriptions.connect++;
    const off = connect.subscribeConnectStore(...args);
    return () => { subscriptions.connect--; off(); };
  });
  registerMUDataFieldRenderers();
  await ensureUiMeta();
}, 20000);
beforeEach(() => {
  subscriptions.models = subscriptions.mappings = subscriptions.connect = subscriptions.starts = 0;
  vi.mocked(collectModelPlcSignals).mockClear();
  for (const group of ['Trigger', 'Data', 'Signals']) persistCollapsed('rv-inspector-group-collapsed', `BarcodeReader:${group}`, false);
  persistCollapsed('rv-inspector-section-collapsed', 'Reader:BarcodeReader', false);
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
});

function fixture(kind: 'node' | 'placed' = 'node', field = 'Unknown', initialMappings: SignalMapping[] = []) {
  const node = new Object3D(); node.name = 'Reader';
  const root = new Object3D(); root.add(node);
  const template = new Object3D(); root.add(template);
  template.userData.realvirtual = { MUData: { Fields: [{ Name: 'Accepted', Type: 'Bool' }] } };
  const data = { Field: field, ReadTime: 0.2, DataInt: null };
  node.userData.realvirtual = { BarcodeReader: data, SignalLinks: { Mappings: initialMappings } };
  const registry = new NodeRegistry(); registry.registerNode('Reader', node);
  const store = new SignalStore();
  store.register('Count', 'Signals/Count', 0, 'PLCInputInt');
  const reader = new RVBarcodeReader(node);
  registry.register('BarcodeReader', 'Reader', reader);
  // Declare real control/feedback contracts, with no simulation or sensor required.
  reader.init({ registry, signalStore: store, root, expectSceneReady: true } as ComponentContext);
  reader.reapplyConfig();
  const manager = new SignalBindingManager(store, registry);
  const listeners = new Set<() => void>();
  // Match LayoutStore: reads retain identity until an update publishes a snapshot.
  let plannerSnapshot = { placed: [{ id: 'placement', signalMappings: initialMappings }] };
  const planner = {
    id: 'layout-planner', findPlacedAncestor: () => ({ id: 'placement', root: node }),
    store: {
      getSnapshot: () => plannerSnapshot,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      updateSignalMappings: (_id: string, next: SignalMapping[]) => {
        plannerSnapshot = { placed: [{ id: 'placement', signalMappings: next }] };
        listeners.forEach(listener => listener());
      },
    },
  };
  const viewer = {
    registry, signalStore: store, signalBindingManager: manager, currentModelRoot: root,
    getPlugin: (id: string) => kind === 'placed' && id === 'layout-planner' ? planner : undefined,
    behaviors: { getActiveBinds: () => [] },
  } as unknown as RVViewer;
  const targetId = kind === 'placed' ? 'placement' : 'Reader';
  const setMappings = (next: SignalMapping[]) => {
    const applied = manager.applyMappings(targetId, node, next);
    expect(applied).toHaveLength(next.length);
    if (kind === 'placed') planner.store.updateSignalMappings(targetId, next);
    else syncNodeSignalBindingPersistence(node, next);
  };
  if (initialMappings.length) manager.applyMappings(targetId, node, initialMappings);
  disposers.push(() => { manager.dispose(); reader.dispose(); });
  return { node, data, viewer, store, setMappings, listeners };
}

function mount(f: ReturnType<typeof fixture>, isFieldVisible?: (field: string) => boolean) {
  return render(<ComponentSection nodePath="Reader" componentType="BarcodeReader" data={f.data}
    overriddenFields={new Set()} consumedOnly viewer={f.viewer} signalStore={f.store}
    isFieldVisible={isFieldVisible} onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} />);
}

function intMapping(): SignalMapping {
  return { kind: 'direct-feedback', componentPath: '.', componentType: 'BarcodeReader', slot: 'DataInt',
    sourceKind: 'internal', signal: 'Count', direction: 'plcInput', enabled: true };
}

describe('one slot model per component section (S6)', () => {
  it.each([1, 9])('shares subscriptions, model scan and picker for %i visible slots', async count => {
    const f = fixture();
    const view = mount(f, count === 1 ? field => field === 'Busy' : undefined);
    const signals = await screen.findByRole('button', { name: 'Signals' }, { timeout: 15000 });
    await waitFor(() => expect(document.querySelectorAll('[data-testid^="slot-row-"]')).toHaveLength(count), { timeout: 15000 });
    if (count === 9) for (const slot of ALL_SLOTS) expect(await screen.findByLabelText(`signal for ${slot}`, {}, { timeout: 15000 })).toBeTruthy();
    // Before S6 all four counts are nine for the full reader, including while collapsed.
    expect(subscriptions.models).toBe(1);
    expect(subscriptions.mappings).toBe(1);
    expect(subscriptions.connect).toBe(1);
    expect(collectModelPlcSignals).toHaveBeenCalledTimes(1);
    const starts = subscriptions.starts;
    const busy = await screen.findByTestId('slot-row-.-direct-feedback-Busy', {}, { timeout: 15000 });
    const wrapper = busy.closest<HTMLElement>('[data-field]')!;
    const heading = signals as HTMLButtonElement;
    heading.focus();
    await userEvent.keyboard('{Enter}');
    expect(heading.getAttribute('aria-expanded')).toBe('false');
    expect(wrapper.hidden).toBe(true);
    expect(screen.queryByRole('button', { name: 'signal for Busy' })).toBeNull();
    expect(document.activeElement).toBe(heading);
    await userEvent.keyboard(' ');
    expect(heading.getAttribute('aria-expanded')).toBe('true');
    expect(wrapper.hidden).toBe(false);
    expect(await screen.findByTestId('slot-row-.-direct-feedback-Busy', {}, { timeout: 15000 })).toBe(busy);
    expect(subscriptions.starts).toBe(starts);
    expect(subscriptions.models).toBe(1);
    expect(subscriptions.mappings).toBe(1);
    expect(subscriptions.connect).toBe(1);
    expect(collectModelPlcSignals).toHaveBeenCalledTimes(1);
    // There is one search surface shared by the section's rows.
    fireEvent.click(await screen.findByLabelText('signal for Busy', {}, { timeout: 15000 }));
    expect(await screen.findAllByPlaceholderText('Search name, address, comment…')).toHaveLength(1);
    view.unmount();
    expect(subscriptions.mappings).toBe(0);
    expect(subscriptions.connect).toBe(0);
    expect(f.listeners.size).toBe(0);
  }, 20000);

  it('shares the model for ungrouped slots and keeps their picker behavior', async () => {
    const f = makeInlineSlotFixture();
    disposers.push(() => f.mgr.dispose());
    render(<ComponentSection nodePath={f.nodePath} componentType="Drive_Simple"
      data={f.node.userData.realvirtual.Drive_Simple} overriddenFields={new Set()} consumedOnly
      viewer={f.viewer} signalStore={f.store}
      onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} />);
    expect(document.querySelector('[data-testid^="rv-field-group-"]')).toBeNull();
    expect(screen.getByTestId('slot-row-.-mapped-signal-Forward')).toBeTruthy();
    expect(screen.getByTestId('slot-row-.-direct-property-Backward')).toBeTruthy();
    expect(subscriptions.models).toBe(1);
    expect(subscriptions.mappings).toBe(1);
    expect(collectModelPlcSignals).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText('signal for Backward'));
    expect(await screen.findByRole('option', { name: 'ModelSig' })).toBeTruthy();
  }, 20000);

  it('preserves a focused scalar draft while mapping changes rerender the shared model', async () => {
    const f = fixture(); mount(f);
    await screen.findByRole('button', { name: 'Data' }, { timeout: 15000 });
    const input = screen.getByLabelText('ReadTime') as HTMLInputElement;
    input.focus();
    fireEvent.change(input, { target: { value: '0.' } });
    act(() => { f.setMappings([intMapping()]); });
    expect(screen.getByLabelText('ReadTime')).toBe(input);
    expect(input.value).toBe('0.');
    expect(document.activeElement).toBe(input);
  }, 20000);
});

describe('slot visibility uses resolved mappings (S4)', () => {
  it.each(['node', 'placed'] as const)('reacts to %s bind/unbind with an empty raw field and a known Bool target', async kind => {
    const f = fixture(kind, 'Accepted');
    const view = mount(f);
    const group = await screen.findByRole('button', { name: 'Signals' }, { timeout: 15000 });
    expect(screen.queryByText('DataInt')).toBeNull();
    const boolRow = screen.getByTestId('slot-row-.-direct-feedback-DataBool');
    const section = view.container.firstElementChild;
    act(() => { f.setMappings([intMapping()]); });
    const intRow = screen.getByTestId('slot-row-.-direct-feedback-DataInt');
    expect(within(intRow).getByLabelText('unbind DataInt')).toBeTruthy();
    expect(f.data.DataInt).toBeNull();
    expect(screen.getByTestId('slot-row-.-direct-feedback-DataBool')).toBe(boolRow);
    // Collapsing does not create another adapter or scan, also when a mapping changes.
    fireEvent.click(group);
    expect(intRow.closest<HTMLElement>('[data-field]')!.hidden).toBe(true);
    act(() => { f.setMappings([]); });
    expect(screen.queryByTestId('slot-row-.-direct-feedback-DataInt')).toBeNull();
    act(() => { f.setMappings([intMapping()]); });
    expect(screen.getByTestId('slot-row-.-direct-feedback-DataInt').closest<HTMLElement>('[data-field]')!.hidden).toBe(true);
    fireEvent.click(group);
    expect(screen.getByLabelText('unbind DataInt')).toBeTruthy();
    expect(view.container.firstElementChild).toBe(section);
    expect(subscriptions.models).toBe(1);
    expect(subscriptions.mappings).toBe(1);
    expect(collectModelPlcSignals).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(subscriptions.mappings).toBe(0);
    expect(subscriptions.connect).toBe(0);
    expect(f.listeners.size).toBe(0);
  }, 20000);

  it('shows a persisted SignalLinks mapping on first render, with the raw field still empty', async () => {
    const f = fixture('node', 'Accepted', [intMapping()]); mount(f);
    await screen.findByRole('button', { name: 'Signals' }, { timeout: 15000 });
    expect(screen.getByLabelText('unbind DataInt')).toBeTruthy();
    expect(f.data.DataInt).toBeNull();
  }, 20000);

  it('keeps the explicit caller visibility gate in effect for a mapped slot', async () => {
    const f = fixture('node', 'Accepted', [intMapping()]); mount(f, field => field !== 'DataInt');
    await screen.findByRole('button', { name: 'Signals' }, { timeout: 15000 });
    expect(screen.queryByText('DataInt')).toBeNull();
    expect(screen.getByText('DataBool')).toBeTruthy();
  }, 20000);
});
