// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { schema, type as componentType } from './fixtures/enum-list-schema';

afterEach(cleanup);

async function show(value: unknown, fieldName = 'Colors') {
  const onEdit = vi.fn();
  render(<FieldRow {...{ value, fieldName, componentType, onEdit }} nodePath="Station" status="consumed"
    isOverridden={false} onReset={vi.fn()} descriptor={schema[fieldName]} viewer={null} signalStore={null} />);
  // The first render also loads the lazy editor chunk.
  await screen.findByRole('group', { name: fieldName }, { timeout: 10_000 });
  return onEdit;
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const select = (name: string) => screen.getByRole('combobox', { name });
async function click(name: string) {
  fireEvent.click(button(name));
  await waitFor(() => expect(screen.getByRole('group', { name: /Colors|Trio|Repeats/ }).getAttribute('aria-busy')).toBe('false'));
}

it('uses named selects, keyboard access, schema bounds, distinct choices and a single row write', async () => {
  const onEdit = await show(['Red', 'Green']);
  const first = select('Colors 1');
  first.focus();
  fireEvent.keyDown(first, { key: 'ArrowDown' });
  expect(screen.getByRole('option', { name: 'Green' }).getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(screen.getByRole('option', { name: 'Blue' }));
  await waitFor(() => expect(select('Colors 1').getAttribute('aria-disabled')).not.toBe('true'));
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(['Blue', 'Green'], true);
  await click('Add Colors');
  expect(onEdit).toHaveBeenLastCalledWith(['Blue', 'Green', 'Red'], true);
  expect(button('Add Colors').disabled).toBe(true);
  expect(document.activeElement).toBe(select('Colors 3'));
  await click('Remove Colors 3');
  expect(document.activeElement).toBe(select('Colors 2'));
  await click('Remove Colors 2');
  expect(button('Remove Colors 1').disabled).toBe(true);
  expect(onEdit).toHaveBeenLastCalledWith(['Blue'], true);
});

it('repairs multiple invalid entries locally and preserves the original until the list is valid', async () => {
  const original = ['badA', 'badB', 'Blue'];
  const onEdit = await show(original);
  expect(screen.getAllByText('Choose an allowed value.')).toHaveLength(2);
  expect(select('Colors 1').textContent).toBe('badA');
  fireEvent.mouseDown(select('Colors 1'));
  fireEvent.click(screen.getByRole('option', { name: 'Red' }));
  expect(select('Colors 1').textContent).toBe('Red');
  expect(select('Colors 2').textContent).toBe('badB');
  expect(onEdit).not.toHaveBeenCalled();
  await click('Remove Colors 2');
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(['Red', 'Blue'], true);
  expect(original).toEqual(['badA', 'badB', 'Blue']);
});

it('builds a three-item list from null and discards an incomplete edit', async () => {
  const onEdit = await show(null, 'Trio');
  await click('Add Trio');
  expect(button('Remove Trio 1').disabled).toBe(true);
  await click('Discard');
  expect(screen.queryAllByRole('combobox')).toHaveLength(0);
  await click('Add Trio');
  await click('Add Trio');
  expect(onEdit).not.toHaveBeenCalled();
  await click('Add Trio');
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(['Red', 'Green', 'Blue'], true);
});

it('allows repetitions and unbounded growth when the schema omits the limits', async () => {
  const onEdit = await show(['Red', 'Red', 'Red'], 'Repeats');
  await click('Add Repeats');
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(['Red', 'Red', 'Red', 'Red'], true);
});

it('marks stored duplicates and refuses a still-duplicate draft', async () => {
  const onEdit = await show(['Red', 'Red', 'Red']);
  await click('Remove Colors 3');
  expect(screen.getAllByText('Choose a distinct value.')).toHaveLength(2);
  expect(onEdit).not.toHaveBeenCalled();
  await click('Remove Colors 2');
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(['Red'], true);
});
