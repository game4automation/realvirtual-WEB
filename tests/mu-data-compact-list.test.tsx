// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Box } from '@mui/material';
import { MUDataStructListRenderer } from '../src/core/hmi/rv-struct-list-field-renderer';
import { inspectorLayoutSx } from '../src/core/hmi/rv-inspector-row';

afterEach(cleanup);

const rows = [
  { Name: 'Barcode', Type: 'Text', Default: '', ShowOnLabel: true },
  { Name: 'Variant', Type: 'Int', Default: 0, ShowOnLabel: false },
  { Name: 'Optional', Type: 'Bool', Default: null, ShowOnLabel: false },
];
const props = { fieldName: 'Fields', componentType: 'MUData', nodePath: 'Cell/Template', viewer: null, signalStore: null };

it('summarizes name, declared type and start value, including empty text and unset', () => {
  render(<MUDataStructListRenderer {...props} value={rows} onEdit={vi.fn()} />);
  for (const name of ['Barcode · Text · ""', 'Variant · Int · 0', 'Optional · Bool · unset']) {
    expect(screen.getByRole('button', { name }).getAttribute('aria-expanded')).toBe('true');
  }
});

it('folds and unfolds with the keyboard and retains the editor instance', () => {
  render(<MUDataStructListRenderer {...props} value={rows} onEdit={vi.fn()} />);
  const editor = screen.getByRole('textbox', { name: 'Fields[0].Default' });
  const toggle = screen.getByRole('button', { name: 'Barcode · Text · ""' });
  toggle.focus();
  fireEvent.keyDown(toggle, { key: 'Enter' });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('textbox', { name: 'Fields[0].Default' })).toBeNull();
  fireEvent.keyDown(toggle, { key: ' ' });
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByRole('textbox', { name: 'Fields[0].Default' })).toBe(editor);
});

it('shows the four shared editors one per line and commits through the supplied row callback', () => {
  const onEdit = vi.fn();
  render(<MUDataStructListRenderer {...props} value={rows} onEdit={onEdit} />);
  const body = screen.getByTestId('struct-body-0');
  const columns = getComputedStyle(body).gridTemplateColumns.split(/\s+/).map(parseFloat);
  expect(columns).toHaveLength(1);
  expect(columns[0]).toBeGreaterThan(0);
  expect(body.children).toHaveLength(4);
  expect(within(body).getByRole('textbox', { name: 'Fields[0].Name' })).toBeTruthy();
  expect(within(body).getByRole('combobox', { name: 'Fields[0].Type' })).toBeTruthy();
  expect(within(body).getByRole('checkbox', { name: 'Fields[0].ShowOnLabel' })).toBeTruthy();
  const editor = within(body).getByRole('textbox', { name: 'Fields[0].Default' });
  fireEvent.change(editor, { target: { value: 'Code-1' } });
  fireEvent.keyDown(editor, { key: 'Enter' });
  expect(onEdit).toHaveBeenCalledExactlyOnceWith([{ ...rows[0], Default: 'Code-1' }, ...rows.slice(1)]);
  expect(rows[0].Default).toBe('');
});

// The entry rows are standard inspector rows: inside the real inspector layout (three tracks, value
// column 3) an own four-track template left the editors in a 0 px column.
it.each([320, 490])('gives every entry editor the value column of the inspector at %i px', width => {
  render(<Box sx={{ width, ...inspectorLayoutSx(width) }}><MUDataStructListRenderer {...props} value={rows} onEdit={vi.fn()} /></Box>);
  const body = screen.getByTestId('struct-body-0');
  const name = within(body).getByRole('textbox', { name: 'Fields[0].Name' }).getBoundingClientRect();
  const type = within(body).getByRole('combobox', { name: 'Fields[0].Type' }).getBoundingClientRect();
  expect(name.width).toBeGreaterThan(width / 3);
  expect(Math.abs(name.left - type.left)).toBeLessThanOrEqual(1);
  for (const row of body.querySelectorAll<HTMLElement>('.rv-inspector-row')) {
    const label = row.querySelector<HTMLElement>('[title]')!.getBoundingClientRect();
    const field = row.querySelector<HTMLElement>('.rv-inspector-field')!.getBoundingClientRect();
    expect(field.left).toBeGreaterThanOrEqual(label.right - 1);
    expect(field.width).toBeGreaterThan(width / 3);
  }
});

it('keeps the first field authorable from an empty legacy Fields list in Phase 1', () => {
  const onEdit = vi.fn();
  render(<MUDataStructListRenderer {...props} value={[]} onEdit={onEdit} />);
  fireEvent.click(screen.getByTestId('struct-add'));
  expect(onEdit).toHaveBeenCalledOnce();
  expect(onEdit.mock.calls[0][0]).toHaveLength(1);
});

it('keeps Add disabled for an empty list without the row commit callback', () => {
  render(<MUDataStructListRenderer {...props} value={[]} />);
  expect((screen.getByTestId('struct-add') as HTMLButtonElement).disabled).toBe(true);
});
