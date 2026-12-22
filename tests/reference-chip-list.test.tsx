// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReferencePickerRow } from '../src/core/hmi/ReferencePickerRow';
import { referenceChipFixture, ref } from './helpers/reference-chip-fixture';
afterEach(cleanup);
it('Alt+arrows preserve missing entries, move focus, announce, and offer remove/add with ordinals', async () => {
  const f = referenceChipFixture(), edit = vi.fn();
  const missing = { type: 'ComponentReference', unresolvedPath: 'Missing', reason: 'missing' };
  function List() {
    const [value, setValue] = useState<unknown[]>([ref('A1'), missing, ref('A2')]);
    return <ReferencePickerRow fieldName="Axis" value={value} target={{ kind: 'component', componentType: 'Drive' }}
      array ordered viewer={f.viewer} nodePath="Cell/Owner" onEdit={next => { edit(next); setValue(next as unknown[]); }} />;
  }
  render(<List />);
  const first = screen.getByRole('button', { name: 'A1' }); first.focus();
  fireEvent.keyDown(first, { altKey: true, key: 'ArrowDown' });
  await waitFor(() => expect(edit).toHaveBeenLastCalledWith([missing, ref('A1'), ref('A2')]));
  expect(document.activeElement?.getAttribute('aria-label')).toBe('A1');
  expect((await screen.findByRole('status')).textContent).toContain('position 2 of 3');
  expect(screen.getByRole('group', { name: 'Missing reference' }).textContent).toContain('1');
  fireEvent.click(screen.getByRole('button', { name: 'Axis: move 2 up' }));
  await waitFor(() => expect(edit).toHaveBeenLastCalledWith([ref('A1'), missing, ref('A2')]));
  fireEvent.click(screen.getByRole('button', { name: 'Unlink Missing' }));
  expect(edit).toHaveBeenLastCalledWith([ref('A1'), ref('A2')]);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Axis: add Drive' }) as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name: 'Axis: add Drive' }));
  fireEvent.click(await screen.findByRole('option', { name: 'A3' }));
  expect(edit).toHaveBeenLastCalledWith([ref('A1'), ref('A2'), ref('A3')]);
});

it.each(['resolve', 'refuse', 'throw', 'done'] as const)('locks quick list actions until a delayed edit settles (%s)', async outcome => {
  const f = referenceChipFixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const edit = vi.fn();
  function List() {
    const [value, setValue] = useState<unknown[]>([ref('A1'), ref('A2')]);
    const apply = async (next: unknown) => {
      await gate;
      if (outcome === 'throw') throw new Error('Delayed refusal');
      if (outcome === 'refuse') return { ok: false, error: 'Delayed refusal' };
      setValue(next as unknown[]);
      return { ok: true };
    };
    return <ReferencePickerRow fieldName="Axis" value={value} array ordered
      target={{ kind: 'component', componentType: 'Drive' }} viewer={f.viewer} nodePath="Cell/Owner"
      onEdit={next => { edit(next); return outcome === 'done' ? { ok: true, done: apply(next) } : apply(next); }} />;
  }
  render(<List />);
  const a = screen.getByRole('button', { name: 'A1' }), b = screen.getByRole('button', { name: 'A2' });
  // Both key events reach the row even before React paints disabled controls.
  act(() => { fireEvent.keyDown(a, { key: 'Delete' }); fireEvent.keyDown(b, { key: 'Backspace' }); });
  expect(edit).toHaveBeenCalledExactlyOnceWith([ref('A2')]);
  for (const name of ['Unlink A2', 'Axis: move 2 up', 'Axis: add Drive']) {
    const button = screen.getByRole('button', { name }) as HTMLButtonElement;
    expect(button.disabled).toBe(true); fireEvent.click(button);
  }
  fireEvent.keyDown(b, { altKey: true, key: 'ArrowUp' });
  expect(edit).toHaveBeenCalledTimes(1); expect(screen.queryByRole('listbox')).toBeNull();
  await act(async () => { release(); await gate; });
  await waitFor(() => expect((screen.getByRole('button', { name: 'Unlink A2' }) as HTMLButtonElement).disabled).toBe(false));
  if (outcome === 'resolve' || outcome === 'done') {
    expect(screen.queryByRole('button', { name: 'A1' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Unlink A2' }));
    await waitFor(() => expect(edit).toHaveBeenLastCalledWith([]));
    await waitFor(() => expect(screen.queryAllByRole('group')).toEqual([]));
    expect(edit).toHaveBeenCalledTimes(2);
  } else {
    expect((await screen.findByRole('alert')).textContent).toContain('Delayed refusal');
    expect(screen.getByRole('button', { name: 'A1' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Unlink A2' }));
    await waitFor(() => expect(edit).toHaveBeenLastCalledWith([ref('A1')]));
    expect(edit).toHaveBeenCalledTimes(2);
  }
});

it('a readonly ordered list refuses buttons, unlink keys and Alt+arrows', () => {
  const f = referenceChipFixture(), edit = vi.fn(), value = [ref('A1'), ref('A2')];
  render(<ReferencePickerRow fieldName="Axis" value={value} array ordered disabled
    disabledReason="Reference editing is read-only in a variant. Switch to Base to edit references."
    target={{ kind: 'component', componentType: 'Drive' }} viewer={f.viewer} nodePath="Cell/Owner" onEdit={edit} />);
  const first = screen.getByRole('button', { name: 'A1' });
  fireEvent.keyDown(first, { altKey: true, key: 'ArrowDown' }); fireEvent.keyDown(first, { key: 'Delete' });
  const down = screen.getByRole('button', { name: 'Axis: move 1 down' }) as HTMLButtonElement;
  expect(down.disabled).toBe(true); fireEvent.click(down);
  expect(screen.queryByRole('button', { name: 'Unlink A1' })).toBeNull();
  expect(edit).not.toHaveBeenCalled(); expect(value).toEqual([ref('A1'), ref('A2')]);
});
