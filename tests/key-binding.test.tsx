// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { useState } from 'react';
import { Object3D } from 'three';
import { RVKeyBinding } from '../src/core/engine/rv-key-binding';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { registerKeyboardScope, unregisterKeyboardScope } from '../src/core/engine/rv-selection-manager';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import { KeyBindingPlugin } from '../src/features/key-binding.body';
import type { PluginContext } from '../src/core/rv-plugin-context';
import type { RVViewer } from '../src/core/rv-viewer';
import { FieldRow } from '../src/core/hmi/rv-field-row';

const scopes: HTMLElement[] = [];
const owners: object[] = [];
afterEach(() => {
  RVKeyBinding.clearAll();
  for (const owner of owners.splice(0)) RVKeyBinding.removeHost(owner);
  for (const scope of scopes.splice(0)) { unregisterKeyboardScope(scope); scope.remove(); }
  cleanup(); vi.restoreAllMocks();
});
function scope(): HTMLElement {
  const element = document.createElement('div'); element.tabIndex = 0;
  document.body.appendChild(element); registerKeyboardScope(element); scopes.push(element);
  return element;
}
function fixture(mode: 'Momentary' | 'Toggle' = 'Momentary', isPrimary = false) {
  const container = scope();
  const events = new EventEmitter<ViewerEvents>(); owners.push(events);
  RVKeyBinding.setHost(events, { scope: container, isPrimary, active: true });
  const store = new SignalStore(); store.register('Press', 'Signals/Press', false, 'PLCInputBool');
  const binding = new RVKeyBinding(new Object3D()); binding.node.name = 'Flipper';
  binding.Signal = 'Signals/Press'; binding.Keys = ['KeyZ', 'ArrowLeft']; binding.Mode = mode;
  const registry = new NodeRegistry(); registry.registerNode('Flipper', binding.node);
  binding.init({ signalStore: store, registry, events } as ComponentContext);
  return { container, events, store, binding };
}
function key(target: EventTarget, kind: 'keydown' | 'keyup', code: string, extra: KeyboardEventInit = {}): void {
  target.dispatchEvent(new KeyboardEvent(kind, { code, bubbles: true, cancelable: true, ...extra }));
}

describe('KeyBinding input (plan-2738 P2a)', () => {
  it('momentary emits true/false through an identified hmi writer', () => {
    const { container, store } = fixture();
    key(container, 'keydown', 'KeyZ'); expect(store.get('Press')).toBe(true);
    key(container, 'keyup', 'KeyZ'); expect(store.get('Press')).toBe(false);
    expect(store.getWriterInventory()).toEqual([expect.objectContaining({ writerId: 'hmi:keybinding:Flipper', writerKind: 'hmi', slotContext: 'Flipper', writeCount: 2 })]);
  });
  it('overlapping keys remain true until the last release, independent of release order', () => {
    const { container, store } = fixture();
    key(container, 'keydown', 'KeyZ'); key(container, 'keydown', 'ArrowLeft');
    key(container, 'keyup', 'KeyZ'); expect(store.get('Press')).toBe(true);
    key(container, 'keyup', 'ArrowLeft'); expect(store.get('Press')).toBe(false);
    key(container, 'keydown', 'ArrowLeft'); key(container, 'keydown', 'KeyZ');
    key(container, 'keyup', 'ArrowLeft'); expect(store.get('Press')).toBe(true);
    key(container, 'keyup', 'KeyZ'); expect(store.get('Press')).toBe(false);
    expect(store.getWriterInventory()[0].writeCount).toBe(4);
  });
  it('toggle changes once per fresh keydown and ignores repeat, duplicate down and keyup', () => {
    const { container, store } = fixture('Toggle');
    key(container, 'keydown', 'KeyZ'); key(container, 'keydown', 'KeyZ', { repeat: true }); key(container, 'keydown', 'KeyZ');
    key(container, 'keyup', 'KeyZ'); expect(store.get('Press')).toBe(true);
    key(container, 'keydown', 'KeyZ'); expect(store.get('Press')).toBe(false);
    key(container, 'keyup', 'KeyZ'); expect(store.get('Press')).toBe(false);
    expect(store.getWriterInventory()[0].writeCount).toBe(2);
  });
  it.each(['input', 'textarea', 'select', 'contenteditable', 'combobox', 'shadow-input'])('does not start a write in %s', kind => {
    const { container, store } = fixture();
    let target: HTMLElement;
    if (kind === 'shadow-input') {
      const host = document.createElement('div'); container.appendChild(host);
      target = document.createElement('input'); host.attachShadow({ mode: 'open' }).appendChild(target);
    } else {
      target = document.createElement(['input', 'textarea', 'select'].includes(kind) ? kind : 'div');
      if (kind === 'contenteditable') target.contentEditable = 'true';
      if (kind === 'combobox') target.setAttribute('role', 'combobox');
      container.appendChild(target);
    }
    key(target, 'keydown', 'KeyZ', { composed: true }); key(target, 'keyup', 'KeyZ', { composed: true });
    expect(store.getWriterInventory()).toEqual([]);
  });
  it('ignores browser chords, composition and reserved keys', () => {
    const { container, store } = fixture();
    for (const extra of [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { isComposing: true }]) {
      key(container, 'keydown', 'KeyZ', extra); key(container, 'keyup', 'KeyZ', extra);
    }
    for (const code of ['KeyF', 'KeyR', 'Escape']) { key(container, 'keydown', code); key(container, 'keyup', code); }
    expect(store.getWriterInventory()).toEqual([]);
  });
  it.each(['Momentary', 'Toggle'] as const)('releases %s on window blur and hidden document', mode => {
    const { container, store } = fixture(mode);
    key(container, 'keydown', 'KeyZ'); window.dispatchEvent(new Event('blur')); expect(store.get('Press')).toBe(false);
    key(container, 'keydown', 'KeyZ'); expect(store.get('Press')).toBe(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    document.dispatchEvent(new Event('visibilitychange')); expect(store.get('Press')).toBe(false);
  });
  it('releases a held key after focus moved into an editor', () => {
    const { container, store } = fixture();
    key(container, 'keydown', 'KeyZ');
    const input = document.createElement('input'); container.appendChild(input);
    key(input, 'keyup', 'KeyZ'); expect(store.get('Press')).toBe(false);
  });
  it('honors viewer ownership, including primary fallback outside every registered scope', () => {
    const { container, store } = fixture('Momentary', true); const other = scope();
    key(other, 'keydown', 'KeyZ'); expect(store.getWriterInventory()).toEqual([]);
    key(document.body, 'keydown', 'KeyZ'); expect(store.get('Press')).toBe(true);
    key(document.body, 'keyup', 'KeyZ'); expect(store.get('Press')).toBe(false);
    key(container, 'keydown', 'KeyZ'); expect(store.get('Press')).toBe(true);
  });
  it('a secondary viewer ignores keys outside its scope', () => {
    const { store } = fixture(); key(document.body, 'keydown', 'KeyZ'); expect(store.getWriterInventory()).toEqual([]);
  });
  it('reconfiguration releases the former signal and disabled bindings have no input writes', () => {
    const { container, store, binding } = fixture(); store.register('New', 'Signals/New', false, 'PLCInputBool');
    key(container, 'keydown', 'KeyZ'); binding.Signal = 'Signals/New'; binding.Keys = ['KeyM']; binding.reapplyConfig();
    expect(store.get('Press')).toBe(false); key(container, 'keydown', 'KeyZ'); expect(store.get('New')).toBe(false);
    key(container, 'keydown', 'KeyM'); expect(store.get('New')).toBe(true);
    binding.Enabled = false; binding.reapplyConfig(); expect(store.get('New')).toBe(false);
    key(container, 'keydown', 'KeyM'); expect(store.get('New')).toBe(false);
  });
  it('dispose releases the signal and removes all keyboard listeners', () => {
    const { container, store, binding } = fixture(); key(container, 'keydown', 'KeyZ');
    binding.dispose(); expect(store.get('Press')).toBe(false);
    const count = store.getWriterInventory()[0].writeCount;
    key(container, 'keyup', 'KeyZ'); key(container, 'keydown', 'KeyZ'); window.dispatchEvent(new Event('blur'));
    expect(store.getWriterInventory()[0].writeCount).toBe(count);
    expect(RVKeyBinding.bindings).not.toContain(binding);
  });
  it('the context supplies live keyboard scope data without exposing a viewer pointer', () => {
    const host = { keyboardScope: scope(), keyboardScopeIsPrimary: false };
    const ctx = new PluginContextImpl(host as RVViewer);
    expect(ctx.keyboardScope).toBe(host.keyboardScope); expect(ctx.keyboardScopeIsPrimary).toBe(false);
    host.keyboardScope = scope(); expect(ctx.keyboardScope).toBe(host.keyboardScope);
  });
  it('claims live codes only for the owning viewer and yields on suspension or disabled input', async () => {
    const { container, events, binding } = fixture();
    const plugin = new KeyBindingPlugin();
    plugin.init({} as RVViewer, { events, keyboardScope: container, keyboardScopeIsPrimary: false,
      whenSceneReady: async () => {} } as PluginContext);
    plugin.onModelLoaded();
    const claimed = (target: EventTarget, code: string, extra: KeyboardEventInit = {}) =>
      !target.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, code, ...extra }));
    try {
      expect(claimed(scope(), 'KeyZ')).toBe(false);
      expect(claimed(container, 'KeyZ', { ctrlKey: true })).toBe(false);
      expect(claimed(container, 'KeyZ')).toBe(true);
      binding.Keys = ['Space'];
      binding.reapplyConfig();
      expect(claimed(container, 'KeyZ')).toBe(false);
      const button = document.createElement('button');
      container.appendChild(button);
      const focusedKey = vi.fn();
      button.addEventListener('keydown', focusedKey);
      expect(claimed(button, 'Space')).toBe(true);
      expect(claimed(button, 'Space', { repeat: true })).toBe(true);
      expect(focusedKey).not.toHaveBeenCalled();
      plugin.onDeactivate();
      expect(claimed(button, 'Space')).toBe(false);
      await plugin.onActivate();
      expect(claimed(button, 'Space')).toBe(true);
      binding.onOwnershipChanged(false);
      expect(claimed(button, 'Space')).toBe(false);
      binding.onOwnershipChanged(true);
      binding.Enabled = false;
      binding.reapplyConfig();
      expect(claimed(button, 'Space')).toBe(false);
    } finally { plugin.dispose(); }
  });
  it('feature deactivation, model clear and disposal release this viewer only', async () => {
    const own = fixture(), other = fixture();
    const plugin = new KeyBindingPlugin();
    plugin.init({} as RVViewer, { events: own.events, keyboardScope: own.container, keyboardScopeIsPrimary: false, whenSceneReady: async () => {} } as PluginContext);
    key(own.container, 'keydown', 'KeyZ'); plugin.onDeactivate(); expect(own.store.get('Press')).toBe(false);
    key(own.container, 'keydown', 'KeyZ'); expect(own.store.get('Press')).toBe(false);
    await plugin.onActivate(); key(own.container, 'keydown', 'KeyZ'); expect(own.store.get('Press')).toBe(true);
    plugin.onModelCleared(); expect(own.store.get('Press')).toBe(false); expect(RVKeyBinding.bindings).toContain(other.binding);
    plugin.dispose(); key(own.container, 'keydown', 'KeyZ'); expect(own.store.get('Press')).toBe(false);
    key(other.container, 'keydown', 'KeyZ'); expect(other.store.get('Press')).toBe(true);
  });
});

function ListHarness({ readonly = false, initial = ['KeyZ'] }: { readonly?: boolean; initial?: unknown }) {
  const [value, setValue] = useState(initial);
  return <><FieldRow value={value} componentType="KeyBinding" fieldName="Keys" nodePath="Flipper"
    status="consumed" isOverridden={false} onReset={vi.fn()} descriptor={{ ...RVKeyBinding.schema.Keys, readonly }}
    viewer={null} signalStore={null} onEdit={setValue} />
    <output data-testid="stored">{JSON.stringify(value)}</output></>;
}

describe('KeyBinding Keys Inspector editor (plan-2738 P2a)', () => {
  it('uses enum selects with add/remove, enforces 1..3 and canonical values', async () => {
    render(<ListHarness />);
    await screen.findByRole('group', { name: 'Keys' }, { timeout: 10_000 });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect((screen.getByRole('button', { name: 'Remove Keys 1' }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole('combobox', { name: 'Keys 1' }));
    await userEvent.click(screen.getByRole('option', { name: /^Space$/ }));
    await waitFor(() => expect(screen.getByTestId('stored').textContent).toBe('["Space"]'));
    await userEvent.click(screen.getByRole('button', { name: 'Add Keys' }));
    await userEvent.click(screen.getByRole('button', { name: 'Add Keys' }));
    expect(screen.getAllByRole('combobox')).toHaveLength(3);
    expect((screen.getByRole('button', { name: 'Add Keys' }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Remove Keys 3' }));
    expect(screen.getAllByRole('combobox')).toHaveLength(2);
  });
  it('readonly blocks list and select keyboard interaction', () => {
    render(<ListHarness readonly />);
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByTestId('stored').textContent).toBe('["KeyZ"]');
    expect(screen.queryByRole('button', { name: 'Add Keys' })).toBeNull();
    expect(screen.queryByRole('listbox')).toBeNull();
  });
  it('leaves invalid stored values visible without committing a replacement', async () => {
    render(<ListHarness initial={['Escape']} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Choose an allowed value.');
    expect(screen.getByTestId('stored').textContent).toBe('["Escape"]');
  });
});
