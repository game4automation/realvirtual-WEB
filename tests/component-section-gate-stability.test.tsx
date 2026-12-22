// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Object3D } from 'three';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { registerMUDataFieldRenderers } from '../src/core/hmi/rv-mu-data-field-renderers';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { warmInspectorRuleModules } from './helpers/inspector-rule-setup';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { RVMUDataWriter } from '../src/core/engine/rv-mu-data-writer';
import { RVBarcodeReader } from '../src/core/engine/rv-barcode-reader';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import type { ModeId } from '../src/core/rv-mode-manager';
import type { RVViewer } from '../src/core/rv-viewer';

const disposers: (() => void)[] = [];
// Fetch adapter/group chunks outside every case's clock.
await warmInspectorRuleModules();
beforeAll(async () => {
  registerMUDataFieldRenderers();
  // The shared group loader completes metadata hydration before the first section mounts.
  await loadFieldGroups();
});
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
});

function fixture(componentType: 'MUDataWriter' | 'BarcodeReader' | 'Drive_FollowPosition', withManager: boolean) {
  const node = new Object3D(); node.name = 'Station';
  const root = new Object3D(); root.add(node);
  const registry = new NodeRegistry(); registry.registerNode('Station', node);
  const store = new SignalStore();
  const component = componentType === 'MUDataWriter' ? new RVMUDataWriter(node)
    : componentType === 'BarcodeReader' ? new RVBarcodeReader(node) : new RVDriveFollowPosition(node);
  registry.register(componentType, 'Station', component);
  const data = componentType === 'MUDataWriter' ? { Field: 'Unknown', Source: 'Signal' }
    : componentType === 'BarcodeReader' ? { Field: 'Unknown', ReadTime: 0.2 }
    : { PositionTolerance: 0.2 };
  node.userData.realvirtual = { [componentType]: data };
  if (component instanceof RVMUDataWriter || component instanceof RVBarcodeReader) {
    component.init({ registry, signalStore: store, root, expectSceneReady: true } as ComponentContext);
  }
  const manager = new SignalBindingManager(store, registry);
  disposers.push(() => { manager.dispose(); component.dispose(); });
  const listeners = new Set<() => void>();
  let version = 0;
  const modes = {
    activeMode: 'commissioning' as ModeId,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => version,
    set(mode: ModeId) { modes.activeMode = mode; version++; listeners.forEach(listener => listener()); },
  };
  const viewer = {
    registry, signalStore: store, signalBindingManager: withManager ? manager : null,
    currentModelRoot: root, modes, getPlugin: () => undefined,
    behaviors: { getActiveBinds: () => [] },
  } as unknown as RVViewer;
  for (const group of ['Trigger', 'Data', 'Signals']) {
    persistCollapsed('rv-inspector-group-collapsed', `${componentType}:${group}`, false);
  }
  persistCollapsed('rv-inspector-section-collapsed', `Station:${componentType}`, false);
  const onFieldEdit = vi.fn();
  const section = () => <ComponentSection nodePath="Station" componentType={componentType} data={data}
    overriddenFields={new Set()} consumedOnly viewer={viewer} signalStore={store}
    onFieldEdit={onFieldEdit} onFieldReset={() => {}} onResetComponent={() => {}} />;
  return { viewer, manager, modes, listeners, section, onFieldEdit };
}

// These tests exercise the real section and gate, with real slot models. Before R4-1,
// the callback's field list moved into/out of BindableSlotRows at each transition.
describe.each(['MUDataWriter', 'BarcodeReader', 'Drive_FollowPosition'] as const)('%s editor identity (inspector-editors 12, 13)', componentType => {
  it.each(['linking gate', 'late manager'] as const)('keeps an uncommitted focused draft across %s changes', async transition => {
    const f = fixture(componentType, transition === 'linking gate');
    const view = render(f.section());
    const field = componentType === 'MUDataWriter' ? 'Field'
      : componentType === 'BarcodeReader' ? 'ReadTime' : 'PositionTolerance';
    // The preloaded groups and synchronous mount commit expose the group and real slot rows.
    if (componentType !== 'Drive_FollowPosition') expect(screen.getByRole('button', { name: 'Data' })).toBeTruthy();
    expect(view.container.querySelectorAll('[data-testid^="slot-row-"]').length).toBeGreaterThan(0);
    const wrapper = view.container.querySelector<HTMLElement>(`[data-field="${field}"]`)!;
    const input = screen.getByLabelText(field) as HTMLInputElement;
    const draft = componentType === 'MUDataWriter' ? 'Uncommitted field name' : '0.';
    input.focus();
    fireEvent.change(input, { target: { value: draft } });
    const assertDraft = () => {
      expect(view.container.querySelector(`[data-field="${field}"]`)).toBe(wrapper);
      expect(screen.getByLabelText(field)).toBe(input);
      expect(input.isConnected).toBe(true);
      expect(input.value).toBe(draft);
      expect(document.activeElement).toBe(input);
      expect(input.closest('[hidden]')).toBeNull();
      expect(f.onFieldEdit).not.toHaveBeenCalled();
    };
    assertDraft();
    if (transition === 'linking gate') {
      // No parent rerender: use the exact mode subscription read by the gate.
      act(() => f.modes.set('hmi'));
      expect(view.container.querySelectorAll('[data-testid^="slot-row-"]')).toHaveLength(0);
      assertDraft();
      act(() => f.modes.set('commissioning'));
      expect(view.container.querySelectorAll('[data-testid^="slot-row-"]').length).toBeGreaterThan(0);
      assertDraft();
    } else {
      expect(view.container.querySelector('[aria-label^="signal for "]')).toBeNull();
      f.viewer.signalBindingManager = f.manager;
      view.rerender(f.section());
      expect(view.container.querySelector('[aria-label^="signal for "]')).not.toBeNull();
      assertDraft();
    }
    view.unmount();
    expect(f.listeners.size).toBe(0);
  }, 20000);
});
