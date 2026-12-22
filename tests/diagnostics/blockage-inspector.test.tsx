// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BlockageBudgetFieldRenderer } from '../../src/core/hmi/rv-blockage-budget-field-renderer';
import { ComponentSection, loadFieldGroups } from '../../src/core/hmi/rv-component-section';
import { getSignalSlotFields, loadSchemaFromSpec, getCapabilities } from '../../src/core/engine/rv-component-registry';
import { warmInspectorRuleModules } from '../helpers/inspector-rule-setup';

// Fetch the lazy editor and inspector chunks before the per-test clock starts.
await Promise.all([warmInspectorRuleModules(), import('../../src/core/hmi/rv-blockage-budget-field-editor')]);
beforeAll(async () => {
  // Group-loader completion supplies metadata and rules before the section mounts.
  await loadFieldGroups();
});

async function editorReady() {
  // The mounted React.lazy boundary retries when its editor import resolves inside act.
  await act(async () => { await import('../../src/core/hmi/rv-blockage-budget-field-editor'); });
}
afterEach(cleanup);
async function field(fieldName: string, value: unknown) {
  const onEdit = vi.fn();
  render(<BlockageBudgetFieldRenderer fieldName={fieldName} value={value} nodePath="Line"
    componentType="BlockageBudget" viewer={null} signalStore={null} onEdit={onEdit} />);
  await editorReady();
  return onEdit;
}
it('shows seconds and rejects idle below wait at the field', async () => {
  const edit = await field('MaxIdleSec', 120);
  expect(screen.getByRole('textbox')).toBeTruthy();
  expect(screen.getByText('s')).toBeTruthy();
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '59' } }); fireEvent.blur(input);
  expect(screen.getByRole('alert').textContent).toContain('at least Max Wait'); expect(edit).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '60' } }); fireEvent.blur(input);
  expect(edit).toHaveBeenCalledWith(60);
});
it('clears to inheritance and shows inherited value and source', async () => {
  const edit = await field('MaxWaitSec', 80);
  expect(screen.getByRole('textbox')).toBeTruthy();
  const input = screen.getByRole('textbox');
  expect(input.getAttribute('placeholder')).toBe('60 s (default)');
  fireEvent.change(input, { target: { value: '' } }); fireEvent.blur(input);
  expect(edit).toHaveBeenCalledWith(null);
});
it('rejects negative warmup and accepts decimal commas', async () => {
  const edit = await field('WarmupSec', 30); const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '-1' } }); fireEvent.blur(input); expect(edit).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '0,5' } }); fireEvent.blur(input); expect(edit).toHaveBeenCalledWith(0.5);
});
it('offers known wait kinds as a multi-select without free text', async () => {
  const edit = await field('ExpectedWaits', ['charge']);
  expect(screen.getByRole('combobox')).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.mouseDown(screen.getByRole('combobox'));
  expect(screen.getByRole('listbox').getAttribute('aria-multiselectable')).toBe('true');
  fireEvent.click(screen.getByRole('option', { name: 'setup' }));
  expect(edit).toHaveBeenCalledWith(['charge', 'setup']);
});
it('uses the standard signal-slot rows and exposes inherited fields on an empty declaration', async () => {
  const data = {};
  render(<ComponentSection nodePath="Line" componentType="BlockageBudget" data={data}
    overriddenFields={new Set()} consumedOnly viewer={null} signalStore={null}
    onFieldEdit={vi.fn()} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
  await editorReady();
  expect(screen.getByLabelText('Max Idle')).toBeTruthy();
  for (const field of ['SignalSuppress', 'SignalBlockageFound']) {
    expect(screen.getByTestId(`slot-row-.-mapped-signal-${field}`)).toBeTruthy();
  }
  expect(data).toEqual({});
  expect(getSignalSlotFields('BlockageBudget').map(s => s.field)).toEqual(['SignalSuppress', 'SignalBlockageFound']);
  expect(loadSchemaFromSpec('BlockageBudget').ExpectedWaits.type).toBe('json');
  expect(loadSchemaFromSpec('BlockageBudget').MaxIdleSec).toMatchObject({ type: 'number', unit: 's' });
  expect(getCapabilities('BlockageBudget')).toMatchObject({ claimsNode: false, pick: 'none' });
});
