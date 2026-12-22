// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2396: the field tooltip comes from the schema `description`, which lives in a lazily loaded
 * chunk (`ensureDescriptions`). Hover or focus first loads the tooltip implementation;
 * the label and editor stay mounted while descriptions settle.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const state = vi.hoisted(() => ({ loaded: false, listeners: new Set<() => void>(), reject: null as null | (() => void), resolve: null as null | (() => void), text: 'Name of the MUData field to read.' }));

vi.mock('../src/core/engine/rv-component-schema-info', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/engine/rv-component-schema-info')>();
  return {
    ...actual,
    subscribeDescriptions: (listener: () => void) => { state.listeners.add(listener); return () => { state.listeners.delete(listener); }; },
    descriptionsLoaded: () => state.loaded,
    getFieldDescription: (type: string, field: string) =>
      state.loaded && type.startsWith('BarcodeReader') && (field === 'Field' || field === 'Sensor') ? state.text : '',
    ensureDescriptions: () => new Promise<void>((resolve, reject) => {
      state.reject = () => reject(new Error('load failed'));
      state.resolve = () => { state.loaded = true; state.listeners.forEach(listener => listener()); resolve(); };
    }),
  };
});

import { registerMUDataFieldRenderers } from '../src/core/hmi/rv-mu-data-field-renderers';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { TooltipTestTheme } from './helpers/tooltip-clock';

beforeEach(() => { state.loaded = false; state.resolve = null; state.reject = null; });
afterEach(() => { cleanup(); });

function renderRow() {
  return render(<FieldRow fieldName="Field" value="" status="consumed" isOverridden={false}
    onEdit={() => {}} onReset={() => {}} viewer={null} signalStore={null} componentType="BarcodeReader" />,
    { wrapper: TooltipTestTheme });
}

// The tooltip body is a lazy module (plan-2446 1c). Resolve it before the trigger: under load the
// dynamic import alone outlasted waitFor (365-m14, 3 of 5 red). Importing it requests no descriptions;
// only the rendered body does, which the cases below still observe.
beforeAll(async () => { await import('../src/core/hmi/rv-field-tooltip'); });

describe('FieldRow lazy description tooltip', () => {
  it.each(['hover', 'focus'])('loads name and description on %s without replacing the label or editor', async (trigger) => {
    const view = renderRow();
    const label = screen.getByText('Field');
    const editor = view.container.querySelector('input');
    const row = view.container.querySelector('.rv-inspector-row');
    const style = row?.getAttribute('style');
    expect(state.resolve).toBeNull();
    expect(label.closest('[title]')?.getAttribute('title')).toBe('Field');
    if (trigger === 'hover') fireEvent.mouseOver(label);
    else act(() => { label.focus(); });
    await waitFor(() => expect(state.resolve).not.toBeNull());
    expect(screen.queryByText(new RegExp(state.text))).toBeNull();
    await act(async () => { state.resolve!(); });
    const tooltip = await screen.findByRole('tooltip');
    await waitFor(() => expect(tooltip.textContent).toBe(`Field \u2014 ${state.text}`));
    expect(screen.getByText('Field')).toBe(label);
    expect(view.container.querySelector('input')).toBe(editor);
    expect(view.container.querySelector('.rv-inspector-row')).toBe(row);
    expect(row?.getAttribute('style')).toBe(style);
    if (trigger === 'focus') expect(document.activeElement).toBe(label);
  });

  it('unsubscribes when unmounted during description loading', async () => {
    const error = vi.spyOn(console, 'error');
    const view = renderRow();
    fireEvent.mouseOver(screen.getByText('Field'));
    await waitFor(() => expect(state.listeners.size).toBe(1));
    view.unmount();
    expect(state.listeners.size).toBe(0);
    await act(async () => { state.resolve!(); });
    expect(error.mock.calls.filter(call => /act|unmounted/i.test(String(call[0])))).toEqual([]);
    error.mockRestore();
  });

  it('keeps the technical name available if descriptions fail', async () => {
    renderRow();
    fireEvent.mouseOver(screen.getByText('Field'));
    await waitFor(() => expect(state.reject).not.toBeNull());
    await act(async () => { state.reject!(); });
    expect((await screen.findByRole('tooltip')).textContent).toBe('Field');
  });
  it('shows the sensor picker description on label focus', async () => {
    registerMUDataFieldRenderers();
    const Picker = fieldRendererRegistry.getRenderer('BarcodeReader', 'Sensor')!;
    render(<Picker componentType="BarcodeReader_2" fieldName="Sensor" nodePath="Cell/Reader"
      value={null} viewer={null} signalStore={null} onEdit={() => {}} />, { wrapper: TooltipTestTheme });
    // Await the lazy picker import and React commit before checking the label.
    await act(async () => { await import('../src/core/hmi/ReferencePickerRow'); });
    await waitFor(() => expect(state.resolve).not.toBeNull());
    await act(async () => { state.resolve!(); });
    const label = screen.getByText('Sensor');
    expect(label.getAttribute('tabindex')).toBe('0');
    // MUI checks :focus-visible; dispatching focus alone does not focus the DOM element.
    act(() => { label.focus(); });
    expect(document.activeElement).toBe(label);
    // Wait for the focus-triggered tooltip to appear.
    await screen.findByRole('tooltip');
    expect(screen.getByRole('tooltip').textContent).toBe(state.text);
  });

  it('shows a reference name and description on keyboard focus', async () => {
    render(<FieldRow componentType="BarcodeReader_2" fieldName="Sensor"
      value={{ type: 'ComponentReference', path: 'Cell/Sensor', componentType: 'Sensor' }}
      status="consumed" isOverridden={false} onEdit={() => {}} onReset={() => {}}
      viewer={null} signalStore={null} />, { wrapper: TooltipTestTheme });
    const label = screen.getByText('Sensor');
    act(() => { label.focus(); });
    await waitFor(() => expect(state.resolve).not.toBeNull());
    await act(async () => { state.resolve!(); });
    const tooltip = await screen.findByRole('tooltip');
    await waitFor(() => expect(tooltip.textContent).toBe(`Sensor \u2014 ${state.text}`));
    expect(document.activeElement).toBe(label);
  });
});
