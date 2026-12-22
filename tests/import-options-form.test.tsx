// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { ImportOptionsForm, hasMissingOptions, visibleOptionFields, type OptionData } from '../src/plugins/unified-import/import-options-form';
import type { ImportOptionField } from '../src/core/import/rv-import-format-types';
afterEach(cleanup);
const fields: readonly ImportOptionField[] = [
  { key: 'enabled', label: 'Enabled', type: 'bool', default: false },
  { key: 'width', label: 'Width', type: 'number', default: 20, min: 1, max: 500, step: 5, unit: 'mm', path: 'options' },
  { key: 'name', label: 'Name', type: 'string', default: '' },
  { key: 'unit', label: 'Unit', type: 'enum', default: 0, required: true, unsetValue: 0, values: [{ value: 0, label: 'Select…' }, { value: 1, label: 'Millimetres' }] },
];
function Form({ extra = [], companions = [], capabilities = [], mode }: { extra?: readonly ImportOptionField[]; companions?: string[]; capabilities?: string[]; mode?: 'editor' | 'planner' }) {
  const [values, setValues] = useState<OptionData>({});
  const all = [...fields, ...extra];
  const visible = visibleOptionFields(all, values, companions, capabilities, mode);
  return <><ImportOptionsForm fields={all} values={values} companions={companions} capabilities={capabilities} mode={mode} onChange={setValues} />
    <button disabled={hasMissingOptions(visible, values)}>Import</button><output>{JSON.stringify(values)}</output></>;
}
it('renders all field types, preserves numeric enum values and writes nested values', () => {
  render(<Form />);
  fireEvent.click(screen.getByLabelText('Enabled'));
  fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Bracket' } });
  const width = screen.getByLabelText('Width');
  expect(width.getAttribute('type')).toBe('number');
  expect(width.getAttribute('min')).toBe('1'); expect(width.getAttribute('max')).toBe('500'); expect(width.getAttribute('step')).toBe('5');
  expect(screen.getByText('mm')).toBeTruthy();
  fireEvent.change(width, { target: { value: '35' } });
  fireEvent.mouseDown(screen.getByRole('combobox', { name: /Unit/ }));
  fireEvent.click(screen.getByRole('option', { name: 'Millimetres' }));
  expect(screen.getByRole('status').textContent).toBe(JSON.stringify({ enabled: true, name: 'Bracket', options: { width: 35 }, unit: 1 }));
});
it('shows required errors and blocks import until an enum has been selected', () => {
  render(<Form />);
  expect(screen.getByRole('button', { name: 'Import' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByText('Select a value before importing.')).toBeTruthy();
  fireEvent.mouseDown(screen.getByRole('combobox', { name: /Unit/ })); fireEvent.click(screen.getByRole('option', { name: 'Millimetres' }));
  expect(screen.getByRole('button', { name: 'Import' }).hasAttribute('disabled')).toBe(false);
});
const conditional: readonly ImportOptionField[] = [
  { key: 'height', label: 'Height', type: 'number', default: 3000, when: { key: 'enabled', equals: true } },
  { key: 'scale', label: 'Joint units', type: 'number', default: 0, when: { companion: 'plmxml' } },
  { key: 'connect', label: 'CONNECT', type: 'bool', default: false, capability: 'connect-convert' },
];
it('filters dependent fields, companions and unavailable capabilities', () => {
  render(<Form extra={conditional} />);
  expect(screen.queryByLabelText('Height')).toBeNull();
  expect(screen.queryByLabelText('Joint units')).toBeNull();
  expect(screen.queryByLabelText('CONNECT')).toBeNull();
  fireEvent.click(screen.getByLabelText('Enabled'));
  expect(screen.getByLabelText('Height')).toBeTruthy();
});
it('shows companion and capability fields when available', () => {
  render(<Form extra={conditional} companions={['plmxml']} capabilities={['connect-convert']} />);
  expect(screen.getByLabelText('Joint units')).toBeTruthy(); expect(screen.getByLabelText('CONNECT')).toBeTruthy();
});
it('filters fields by viewer mode and ignores hidden required fields', () => {
  const restricted: readonly ImportOptionField[] = [
    { key: 'editor', label: 'Editor choice', type: 'string', default: '', required: true, modes: ['editor'] },
    { key: 'planner', label: 'Planner choice', type: 'bool', default: true, modes: ['planner'] },
    { key: 'both', label: 'Shared choice', type: 'bool', default: true, modes: ['editor', 'planner'] },
  ];
  expect(visibleOptionFields(restricted, {}, [], [], 'editor').map(f => f.key)).toEqual(['editor', 'both']);
  expect(visibleOptionFields(restricted, {}, [], [], 'planner').map(f => f.key)).toEqual(['planner', 'both']);
  expect(visibleOptionFields(restricted, {})).toEqual([]);
  const { rerender } = render(<ImportOptionsForm fields={restricted} values={{}} mode="editor" onChange={() => {}} />);
  expect(screen.getByLabelText(/Editor choice/)).toBeTruthy();
  expect(screen.queryByLabelText('Planner choice')).toBeNull();
  rerender(<ImportOptionsForm fields={restricted} values={{}} mode="planner" onChange={() => {}} />);
  expect(screen.queryByLabelText(/Editor choice/)).toBeNull();
  expect(screen.getByLabelText('Planner choice')).toBeTruthy();
  expect(hasMissingOptions(visibleOptionFields(restricted, {}, [], [], 'planner'), {})).toBe(false);
});
it('exposes generic help titles for all controls and disables them while importing', () => {
  const withHelp = fields.map(field => ({ ...field, help: `${field.label} help` }));
  const { rerender } = render(<ImportOptionsForm fields={withHelp} values={{}} onChange={() => {}} />);
  for (const field of withHelp) {
    const control = screen.getByLabelText(new RegExp(field.label));
    expect(control.closest('[title]')?.getAttribute('title')).toBe(field.help);
  }
  rerender(<ImportOptionsForm fields={withHelp} values={{}} disabled onChange={() => {}} />);
  expect((screen.getByLabelText('Enabled') as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByLabelText('Width') as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByLabelText('Name') as HTMLInputElement).disabled).toBe(true);
  expect(screen.getByRole('combobox', { name: /Unit/ }).getAttribute('aria-disabled')).toBe('true');
});
