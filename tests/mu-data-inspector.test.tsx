// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BoxGeometry, MeshBasicMaterial, Object3D, Quaternion, Scene, Vector3 } from 'three';
import { MUDataInspectorSection } from '../src/core/hmi/MUDataInspectorSection';
import { InspectorExtensionSections } from '../src/core/hmi/rv-inspector-section-registry';
import { MUDataStore, type MUDataConfig } from '../src/core/engine/rv-mu-data';
import { RVMovingUnit, MUInstancePool } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { TransportFacadeImpl } from '../src/core/facades/transport-facade';
import { MUDataPlugin } from '../src/features/mu-data.body';
import { emitLogicalConsume, emitSimReset } from '../src/core/engine/rv-mu-lifecycle-hooks';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';

const releases: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const off of releases.splice(0).reverse()) off();
  vi.restoreAllMocks();
});

const config: MUDataConfig = { Fields: [
  { Name: 'Code', Type: 'Text', Default: 'SN-1', ShowOnLabel: true },
  { Name: 'Count', Type: 'Int', Default: 7, ShowOnLabel: true },
  { Name: 'Weight', Type: 'Float', Default: 1.25, ShowOnLabel: true },
  { Name: 'Accepted', Type: 'Bool', Default: false, ShowOnLabel: false },
] };

function fixture() {
  const scene = new Scene(), node = new Object3D(), child = new Object3D();
  node.name = 'Part'; node.add(child); scene.add(node);
  const mu = new RVMovingUnit(node, '', new Vector3(.05, .05, .05));
  const manager = new RVTransportManager(); manager.scene = scene; manager.mus.push(mu);
  const transport = new TransportFacadeImpl(manager, null);
  const store = new MUDataStore(); store.initialize(mu.id, config);
  const eachMU = transport.forEachMU.bind(transport);
  releases.push(() => { store.clear(); manager.reset(true); });
  return { node, child, mu, manager, transport, store, eachMU };
}

describe('MU DATA inspector readouts (plan-2328 phase 3)', () => {
  it('shows an em dash for unset values and updates after a write', () => {
    const f = fixture();
    f.store.initialize(f.mu.id, { Fields: [{ Name: 'Count', Type: 'Int', Default: null, ShowOnLabel: true }] });
    render(<MUDataInspectorSection node={f.child} store={f.store} eachMU={f.eachMU} />);
    expect(screen.getByText('\u2014')).toBeTruthy();
    act(() => { f.store.set(f.mu.id, 'Count', 0, 'test'); });
    expect(screen.queryByText('\u2014')).toBeNull();
    expect(screen.getByText('0')).toBeTruthy();
  });

  it('shows the selected clone, including a selected mesh child, with all declared field types read-only', () => {
    const f = fixture();
    const set = vi.spyOn(f.store, 'set');
    render(<MUDataInspectorSection node={f.child} store={f.store} eachMU={f.eachMU} />);
    for (const text of ['MU DATA', 'Code', 'SN-1', 'Count', '7', 'Weight', '1.25', 'Accepted', 'false']) {
      expect(screen.getByText(text)).toBeTruthy();
    }
    expect(document.querySelector('input, textarea, select, [contenteditable="true"]')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByTitle(/reset/i)).toBeNull();
    fireEvent.doubleClick(screen.getByText('SN-1'));
    fireEvent.keyDown(screen.getByText('SN-1'), { key: 'Enter' });
    expect(set).not.toHaveBeenCalled();
  });

  it('updates live values on store changes, including fields hidden on the label', () => {
    const f = fixture();
    render(<MUDataInspectorSection node={f.node} store={f.store} eachMU={f.eachMU} />);
    act(() => { f.store.set(f.mu.id, 'Code', 'SN-2', 'test'); f.store.set(f.mu.id, 'Accepted', true, 'test'); });
    expect(screen.queryByText('SN-1')).toBeNull();
    expect(screen.getByText('SN-2')).toBeTruthy(); expect(screen.getByText('true')).toBeTruthy();
    const before = f.node.userData.realvirtual;
    act(() => f.store.set(f.mu.id, 'Count', 42, 'test'));
    expect(screen.getByText('42')).toBeTruthy();
    expect(f.node.userData.realvirtual).toBe(before); // readouts do not author component values
  });

  it('removes the section immediately on consume/delete and clear with the inspector still open', () => {
    const f = fixture();
    render(<MUDataInspectorSection node={f.node} store={f.store} eachMU={f.eachMU} />);
    act(() => f.store.delete(f.mu.id));
    expect(screen.queryByText('MU DATA')).toBeNull();
    act(() => f.store.initialize(f.mu.id, config));
    expect(screen.getByText('MU DATA')).toBeTruthy();
    act(() => f.store.clear());
    expect(screen.queryByText('MU DATA')).toBeNull();
    // The obsolete selection is still mounted. Further notifications are safe.
    act(() => { f.store.clear(); f.store.delete(f.mu.id); });
    expect(screen.queryByText('MU DATA')).toBeNull();
  });

  it('follows selection by node/engine identity even when display names are identical, and cleans subscriptions', () => {
    const f = fixture();
    const other = new RVMovingUnit(new Object3D(), '', new Vector3(.05, .05, .05));
    other.node.name = f.node.name; f.manager.scene!.add(other.node); f.manager.mus.push(other);
    f.store.initialize(other.id, config); f.store.set(other.id, 'Code', 'other', 'test');
    const onChange = vi.spyOn(f.store, 'onDocumentChange');
    const onMembership = vi.spyOn(f.store, 'onMembershipChange');
    const view = render(<MUDataInspectorSection node={f.node} store={f.store} eachMU={f.eachMU} />);
    expect(screen.getByText('SN-1')).toBeTruthy();
    view.rerender(<MUDataInspectorSection node={other.node} store={f.store} eachMU={f.eachMU} />);
    act(() => f.store.set(f.mu.id, 'Code', 'old selection', 'test'));
    expect(screen.getByText('other')).toBeTruthy(); expect(screen.queryByText('old selection')).toBeNull();
    act(() => f.store.set(other.id, 'Code', 'new selection', 'test'));
    expect(screen.getByText('new selection')).toBeTruthy();
    expect(onChange).toHaveBeenCalledTimes(2); expect(onMembership).toHaveBeenCalledTimes(2);
    view.unmount();
    act(() => { f.store.set(other.id, 'Code', 'unmounted', 'test'); f.store.clear(); });
    expect(document.body.textContent).not.toContain('MU DATA');
  });

  it('shows the live document as an indented read-only tree, one level expanded, and follows nested writes', () => {
    const f = fixture();
    f.store.initialize(f.mu.id, { Fields: [], Data: JSON.stringify({ order: { id: 'A', items: [{ code: 'deep' }] }, empty: null }) });
    const set = vi.spyOn(f.store, 'set');
    render(<MUDataInspectorSection node={f.child} store={f.store} eachMU={f.eachMU} />);
    const tree = screen.getByRole('list', { name: 'MU data document' });
    // Inspector label size, not the page font: the tree is plain list markup.
    expect(getComputedStyle(tree).fontSize).toBe('11px');
    expect(getComputedStyle(tree.querySelector(':scope > li > ul > li')!).fontSize).toBe('11px');
    expect(tree.querySelector(':scope > li > ul > li')?.textContent).toBe('id: A');
    expect(screen.getByText('{2 keys}')).toBeTruthy();
    expect(screen.getByText('[1]')).toBeTruthy();
    expect(screen.getByText('null')).toBeTruthy();
    expect(screen.queryByText('deep')).toBeNull();
    expect(tree.querySelector(':scope > li > ul > li > ul')).toBeNull();
    expect(document.querySelector('input, textarea, select, [contenteditable="true"]')).toBeNull();
    fireEvent.keyDown(screen.getByText('A'), { key: 'Enter' });
    expect(set).not.toHaveBeenCalled();
    act(() => { f.store.set(f.mu.id, 'order.id', 'B'); });
    expect(screen.queryByText('A')).toBeNull(); expect(screen.getByText('B')).toBeTruthy();
  });

  it('renders no section for unrelated nodes, absent data, or the shared node of instanced MUs (V1)', () => {
    const f = fixture();
    const view = render(<MUDataInspectorSection node={new Object3D()} store={f.store} eachMU={f.eachMU} />);
    expect(screen.queryByText('MU DATA')).toBeNull();
    act(() => f.store.delete(f.mu.id));
    view.rerender(<MUDataInspectorSection node={f.node} store={f.store} eachMU={f.eachMU} />);
    expect(screen.queryByText('MU DATA')).toBeNull();
    const geometry = new BoxGeometry(.1, .1, .1), material = new MeshBasicMaterial();
    const pool = new MUInstancePool(geometry, material, 'Part', new Vector3(.05, .05, .05));
    releases.push(() => { f.manager.mus.length = 0; pool.dispose(); geometry.dispose(); material.dispose(); });
    const inst = pool.spawn(new Vector3(), new Quaternion(), 'Part', '');
    f.manager.mus.push(inst); act(() => f.store.initialize(inst.id, config));
    view.rerender(<MUDataInspectorSection node={inst.node} store={f.store} eachMU={f.eachMU} />);
    expect(screen.queryByText('MU DATA')).toBeNull();
  });

  it('registers only for the owning viewer on activation and handles real logical despawn/reset/deactivation', () => {
    const f = fixture();
    const events = new EventEmitter<ViewerEvents>();
    const viewer = events as unknown as RVViewer;
    const context = { events, simulationMode: 'continuous', transport: f.transport } as unknown as PluginContext;
    const plugin = new MUDataPlugin();
    releases.push(() => plugin.dispose());
    const view = render(<InspectorExtensionSections viewer={viewer} node={f.node} />);
    expect(screen.queryByText('MU DATA')).toBeNull();
    act(() => { plugin.init(viewer, context); plugin.handle.store.initialize(f.mu.id, config); });
    expect(screen.getByText('MU DATA')).toBeTruthy();
    act(() => plugin.handle.store.set(f.mu.id, 'Code', 'live', 'test'));
    expect(screen.getByText('live')).toBeTruthy();
    act(() => emitLogicalConsume(events, f.mu));
    expect(screen.queryByText('MU DATA')).toBeNull();
    act(() => {
      f.mu.logicalLifecycleEnded = false;
      plugin.handle.store.initialize(f.mu.id, config);
    });
    expect(screen.getByText('MU DATA')).toBeTruthy();
    act(() => emitSimReset(events)); expect(screen.queryByText('MU DATA')).toBeNull();
    act(() => plugin.handle.store.initialize(f.mu.id, config));
    view.rerender(<InspectorExtensionSections viewer={{} as RVViewer} node={f.node} />);
    expect(screen.queryByText('MU DATA')).toBeNull();
    view.rerender(<InspectorExtensionSections viewer={viewer} node={f.node} />);
    expect(screen.getByText('MU DATA')).toBeTruthy();
    act(() => plugin.onDeactivate()); expect(screen.queryByText('MU DATA')).toBeNull();
    act(() => { plugin.onActivate(); plugin.handle.store.initialize(f.mu.id, config); });
    expect(screen.getAllByText('MU DATA')).toHaveLength(1);
    act(() => events.emit('model-cleared')); expect(screen.queryByText('MU DATA')).toBeNull();
    act(() => plugin.dispose()); expect(screen.queryByText('MU DATA')).toBeNull();
  });
});
