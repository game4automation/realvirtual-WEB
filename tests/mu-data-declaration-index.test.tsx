// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Object3D } from 'three';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { registerMUDataFieldRenderers, muDataStationFieldVisible } from '../src/core/hmi/rv-mu-data-field-renderers';
import { EventEmitter } from '../src/core/rv-events';
import type { RVViewer } from '../src/core/rv-viewer';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import type { AssetApplyListener } from '../src/core/editor/rv-asset-executors';
import type { RvAssetOp } from '../src/core/ops/rv-unified-ops';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { persistCollapsed } from '../src/core/hmi/collapse';
import '../src/core/engine/rv-barcode-reader';

// Unit badge persistence is independent of MUData declarations.
vi.mock('../src/plugins/signal-bind/unit-scale-badge', () => {
  const badges = new Map();
  return { useUnitScaleBadges: () => badges };
});

beforeAll(async () => { registerMUDataFieldRenderers(); await loadFieldGroups(); });
const disposers: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const off of disposers.splice(0)) off();
  setActiveAssetContext(null); vi.restoreAllMocks();
});

function fixture() {
  const root = new Object3D();
  const template = new Object3D(); root.add(template);
  template.userData.realvirtual = { MUData: { Fields: [{ Name: 'Code', Type: 'Int' }] } };
  const events = new EventEmitter<ViewerEvents>();
  const subscriptions = new Map<string, number>();
  const viewer = {
    currentModelRoot: root, documentOpenId: 1,
    on: (name: string, listener: (data: unknown) => void) => {
      subscriptions.set(name, (subscriptions.get(name) ?? 0) + 1);
      const off = events.on(name, listener);
      return () => { off(); subscriptions.set(name, subscriptions.get(name)! - 1); };
    },
  };
  const scan = vi.spyOn(root, 'traverse');
  return { viewer: viewer as unknown as RVViewer, mutableViewer: viewer, root, template, events, subscriptions, scan };
}

function section(viewer: RVViewer, type: 'BarcodeReader' | 'MUDataWriter') {
  const path = `DeclarationIndex/${type}`;
  persistCollapsed('rv-inspector-section-collapsed', `${path}:${type}`, false);
  for (const group of ['Data', 'Trigger', 'Signals']) persistCollapsed('rv-inspector-group-collapsed', `${type}:${group}`, false);
  return <section aria-label={type}><ComponentSection nodePath={path} componentType={type}
    data={{ Field: 'Code', Source: 'Constant', Constant: '1' }} viewer={viewer} signalStore={null}
    overriddenFields={new Set()} consumedOnly onFieldEdit={vi.fn()} onFieldReset={() => {}} onResetComponent={() => {}} /></section>;
}

describe('shared MUData declaration index (S5)', () => {
  it('scans once for all reader slots, both Field editors and Constant; filters edits and releases the shared subscription', async () => {
    const f = fixture();
    const view = render(<>{section(f.viewer, 'BarcodeReader')}{section(f.viewer, 'MUDataWriter')}</>);
    expect(screen.getAllByRole('button', { name: 'Data', expanded: true })).toHaveLength(2);
    expect(screen.getByText('DataInt')).toBeTruthy();
    expect(screen.queryByText('DataBool')).toBeNull();
    expect(screen.getAllByLabelText('Field')).toHaveLength(2);
    expect((screen.getByLabelText('Constant') as HTMLInputElement).type).not.toBe('checkbox');
    expect(f.scan).toHaveBeenCalledTimes(1);
    expect(f.subscriptions.get('component-field-changed')).toBe(1);

    // Live parent renders and collapsed groups reuse exactly the same snapshot.
    const group = within(screen.getByRole('region', { name: 'BarcodeReader' })).getByRole('button', { name: 'Data', expanded: true });
    fireEvent.click(group);
    view.rerender(<>{section(f.viewer, 'BarcodeReader')}{section(f.viewer, 'MUDataWriter')}</>);
    expect(f.scan).toHaveBeenCalledTimes(1);
    act(() => f.events.emit('component-field-changed', { nodePath: 'Axis', componentType: 'Drive', fieldName: 'TargetSpeed' }));
    expect(f.scan).toHaveBeenCalledTimes(1);

    act(() => {
      f.template.userData.realvirtual.MUData.Fields = [{ Name: 'Code', Type: 'Bool' }];
      f.events.emit('component-field-changed', { nodePath: 'Template', componentType: 'MUData', fieldName: 'Fields' });
    });
    expect(f.scan).toHaveBeenCalledTimes(2);
    expect((screen.getByLabelText('Constant') as HTMLInputElement).value).toBe('1');
    expect(screen.getByText(/Bool constants/)).toBeTruthy();
    fireEvent.click(group);
    expect(screen.queryByText('DataInt')).toBeNull();
    expect(screen.getByText('DataBool')).toBeTruthy();
    expect(f.scan).toHaveBeenCalledTimes(2);
    view.rerender(<>{section(f.viewer, 'BarcodeReader')}{null}</>);
    expect(f.subscriptions.get('component-field-changed')).toBe(1);
    expect(f.scan).toHaveBeenCalledTimes(2);
    view.unmount();
    expect([...f.subscriptions.values()].every(count => count === 0)).toBe(true);
  });

  it('shares one lazy rescan for placements, document switches and a changed root, without mixing viewers', () => {
    const f = fixture();
    const off = muDataStationFieldVisible.subscribe!(f.viewer, vi.fn());
    disposers.push(off);
    const visible = (type: string) => muDataStationFieldVisible(`Data${type}`, { Field: 'Code' }, { viewer: f.viewer, nodePath: 'Reader' });
    expect(visible('Int')).toBe(true);
    expect(visible('Bool')).toBe(false);
    expect(f.scan).toHaveBeenCalledTimes(1);
    const placement = new Object3D();
    placement.userData.realvirtual = { MUData: { Fields: [{ Name: 'Code', Type: 'Bool' }] } };
    f.root.add(placement);
    f.events.emit('layout-content-added', { root: placement });
    expect(f.scan).toHaveBeenCalledTimes(1); // callbacks invalidate, never scan
    expect(visible('Int')).toBe(true); // conflicting declarations leave every type available
    expect(visible('Bool')).toBe(true);
    expect(f.scan).toHaveBeenCalledTimes(2);
    f.root.remove(placement);
    f.events.emit('layout-content-removed', { root: placement });
    expect(visible('Bool')).toBe(false);
    expect(f.scan).toHaveBeenCalledTimes(3);
    f.template.userData.realvirtual.MUData.Fields = [{ Name: 'Code', Type: 'Bool' }];
    f.mutableViewer.documentOpenId++;
    expect(visible('Bool')).toBe(true);
    expect(f.scan).toHaveBeenCalledTimes(4);
    const other = fixture();
    expect(muDataStationFieldVisible('DataInt', { Field: 'Code' }, { viewer: other.viewer, nodePath: 'Reader' })).toBe(true);
    expect(other.scan).toHaveBeenCalledTimes(1);
    f.mutableViewer.currentModelRoot = other.root;
    expect(visible('Int')).toBe(true);
    expect(other.scan).toHaveBeenCalledTimes(2);
    off();
    expect([...f.subscriptions.values()].every(count => count === 0)).toBe(true);
  });

  it('observes MUData document ops including undo, ignores foreign component ops and detaches on document change', () => {
    const f = fixture();
    const applied = new Set<AssetApplyListener>();
    const doc = { executor: { addApplyListener: (listener: AssetApplyListener) => {
      applied.add(listener); return () => { applied.delete(listener); };
    } } };
    setActiveAssetContext({ viewer: f.viewer, doc: doc as never });
    const off = muDataStationFieldVisible.subscribe!(f.viewer, vi.fn());
    disposers.push(off);
    const visible = () => muDataStationFieldVisible('DataBool', { Field: 'Code' }, { viewer: f.viewer, nodePath: 'Reader' });
    expect(visible()).toBe(false);
    expect(applied.size).toBe(1);
    const op = (componentType: string, kind = 'setField') => ({ kind, componentType, nodePath: 'Template', fieldName: 'Fields' }) as RvAssetOp;
    for (const kind of ['setField', 'addComponent', 'removeComponent']) {
      applied.forEach(listener => listener(op('Drive', kind), 'forward'));
      expect(visible()).toBe(false);
    }
    expect(f.scan).toHaveBeenCalledTimes(1);
    f.template.userData.realvirtual.MUData.Fields = [{ Name: 'Code', Type: 'Bool' }];
    applied.forEach(listener => listener(op('MUData'), 'forward'));
    expect(visible()).toBe(true);
    expect(f.scan).toHaveBeenCalledTimes(2);
    f.template.userData.realvirtual.MUData.Fields = [{ Name: 'Code', Type: 'Int' }];
    applied.forEach(listener => listener(op('MUData'), 'inverse'));
    expect(visible()).toBe(false);
    expect(f.scan).toHaveBeenCalledTimes(3);
    setActiveAssetContext(null);
    expect(applied.size).toBe(0);
    off();
    expect([...f.subscriptions.values()].every(count => count === 0)).toBe(true);
  });

  it('includes numbered MUData blocks in the same snapshot and refreshes after an unsubscribed interval', () => {
    const f = fixture();
    f.template.userData.realvirtual.MUData_2 = { Fields: [{ Name: 'Serial', Type: 'Text' }] };
    const visible = (field: string, type: string) => muDataStationFieldVisible(`Data${type}`, { Field: field }, { viewer: f.viewer, nodePath: 'Reader' });
    const off = muDataStationFieldVisible.subscribe!(f.viewer, vi.fn());
    disposers.push(off);
    expect(visible('Serial', 'Text')).toBe(true);
    expect(visible('Serial', 'Bool')).toBe(false);
    expect(f.scan).toHaveBeenCalledTimes(1);
    off();
    f.template.userData.realvirtual.MUData_2.Fields[0].Type = 'Bool';
    const nextOff = muDataStationFieldVisible.subscribe!(f.viewer, vi.fn());
    disposers.push(nextOff);
    expect(visible('Serial', 'Bool')).toBe(true);
    expect(visible('Serial', 'Text')).toBe(false);
    expect(f.scan).toHaveBeenCalledTimes(2);
  });

  it('waits for the complete scene after model-loaded and cancels late refreshes after unmount', async () => {
    const f = fixture();
    let finish!: () => void;
    f.viewer.whenSceneReady = () => new Promise<void>(resolve => { finish = resolve; });
    const refresh = vi.fn();
    const off = muDataStationFieldVisible.subscribe!(f.viewer, refresh);
    disposers.push(off);
    const visible = () => muDataStationFieldVisible('DataBool', { Field: 'Code' }, { viewer: f.viewer, nodePath: 'Reader' });
    expect(visible()).toBe(false);
    f.events.emit('model-loaded');
    expect(visible()).toBe(true); // no declarations while loading, so no type is suppressed
    expect(f.scan).toHaveBeenCalledTimes(1);
    f.template.userData.realvirtual.MUData.Fields = [{ Name: 'Code', Type: 'Bool' }];
    f.events.emit('layout-content-added', { root: f.template });
    expect(visible()).toBe(true);
    expect(f.scan).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    expect(visible()).toBe(true);
    expect(f.scan).toHaveBeenCalledTimes(2);
    f.events.emit('model-loaded');
    off(); refresh.mockClear();
    await act(async () => { finish(); });
    expect(refresh).not.toHaveBeenCalled();
    expect([...f.subscriptions.values()].every(count => count === 0)).toBe(true);
  });
});
