// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import type { SignalSetTypePreview } from '../src/core/hmi/editor-command-descriptors';

const path = 'Cell/Signals/Start';
const viewer = { modes: { activeMode: 'editor' } } as unknown as RVViewer;
const preview: SignalSetTypePreview = {
  from: 'PLCOutputBool', to: 'PLCOutputInt',
  bindings: [{ interfaceId: 'mqtt', topic: 'plant/io', connectType: 'PLCOutputBool' }],
  slots: [{ path: 'Cell/Axis', component: 'Drive', field: 'Run', reason: 'Requires Bool' }],
};

function card(componentType = 'PLCOutputBool') {
  render(<ComponentSection nodePath={path} componentType={componentType} data={{ Name: 'Start' }}
    overriddenFields={new Set()} consumedOnly={false} signalValue="false"
    onFieldEdit={vi.fn()} onFieldReset={vi.fn()} onResetComponent={vi.fn()}
    viewer={viewer} signalStore={null} />);
}

beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.typeSwitch']); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('signal type and direction', () => {
  // Merge 2837 with the 6.11.4 quick fix (orchestrator 19.12.): the gate picks exactly one of the two editors.
  it.each([
    ['on', ['signals.typeSwitch'], 'toggles'],
    ['off', [], 'selects'],
  ] as const)('with signals.typeSwitch %s the card shows the %s', (_state, gates, editor) => {
    vi.stubGlobal('__RV_RELEASED_GATES__', gates);
    card();
    const toggles = screen.queryByRole('group', { name: 'Type' });
    const selects = screen.queryByRole('combobox', { name: 'Signal data type' });
    if (editor === 'toggles') {
      expect(toggles).toBeTruthy();
      expect(screen.getByRole('group', { name: 'Direction' })).toBeTruthy();
      expect(selects).toBeNull();
      expect(screen.queryByRole('combobox', { name: 'Signal direction' })).toBeNull();
    } else {
      expect(selects?.textContent).toBe('Bool');
      expect(screen.getByRole('combobox', { name: 'Signal direction' }).textContent).toBe('Output');
      expect(toggles).toBeNull();
      expect(screen.queryByRole('group', { name: 'Direction' })).toBeNull();
    }
  });

  it('previews without changing the selection and only writes on Apply', async () => {
    const execute = vi.spyOn(commandRegistry, 'execute')
      .mockResolvedValueOnce({ ok: true, value: preview })
      .mockResolvedValueOnce({ ok: true, value: { path, type: preview.to } });
    card();
    const group = within(screen.getByRole('group', { name: 'Type' }));
    const current = group.getByRole('button', { name: 'Bool' });
    fireEvent.click(current);
    expect(execute).not.toHaveBeenCalled();
    fireEvent.click(group.getByRole('button', { name: 'Int' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(await dialog.findByText('PLC Output · Bool → PLC Output · Int')).toBeTruthy();
    expect(dialog.getByText(/mqtt · plant\/io/)).toBeTruthy();
    expect(dialog.getByText(/Drive.Run/)).toBeTruthy();
    expect(dialog.getByText(/Requires Bool/)).toBeTruthy();
    expect(current.getAttribute('aria-pressed')).toBe('true');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith('editor.signalSetType', { path, type: preview.to, dryRun: true }, { viewer, origin: 'ui' });
    fireEvent.click(dialog.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenLastCalledWith('editor.signalSetType', { path, type: preview.to, dryRun: false }, { viewer, origin: 'ui' });
  });

  it('previews the opposite direction and cancels without a write', async () => {
    const execute = vi.spyOn(commandRegistry, 'execute')
      .mockResolvedValue({ ok: true, value: { ...preview, to: 'PLCInputBool' } });
    card();
    fireEvent.click(screen.getByRole('button', { name: 'Input' }));
    expect(await screen.findByText('PLC Output · Bool → PLC Input · Bool')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][1]).toEqual({ path, type: 'PLCInputBool', dryRun: true });
  });

  it('shows a preview refusal, disables Apply and closes via X without writing', async () => {
    const execute = vi.spyOn(commandRegistry, 'execute')
      .mockResolvedValue({ ok: false, kind: 'disabled', reason: 'Read-only node' });
    card();
    fireEvent.click(screen.getByRole('button', { name: 'Float' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Read-only node');
    expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('keeps an apply refusal in the dialog', async () => {
    vi.spyOn(commandRegistry, 'execute').mockResolvedValueOnce({ ok: true, value: preview })
      .mockResolvedValueOnce({ ok: false, kind: 'disabled', reason: 'Signal locked' });
    card();
    fireEvent.click(screen.getByRole('button', { name: 'Int' }));
    await screen.findByText('Nothing is removed. One undo step.');
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Signal locked');
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  // Gate off no longer means text: it shows the 6.11.4 selects (merge decision D-M1, tested above).
  it.each([['PLCInputText', 'PLC Input · Text']] as const)(
    'shows just the type for %s with the gate released', (type, text) => {
      card(type);
      expect(screen.getByText(text)).toBeTruthy();
      expect(screen.queryByText('Direction')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Int' })).toBeNull();
    });
});
