// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { ReferencePickerRow } from '../src/core/hmi/ReferencePickerRow';
import { referenceChipFixture, ref } from './helpers/reference-chip-fixture';

afterEach(() => { cleanup(); vi.useRealTimers(); });
it('shows the type and name; activation reveals the exact node and Delete only calls onEdit', async () => {
  const f = referenceChipFixture(), edit = vi.fn();
  const value = ref('A1');
  render(<ReferencePickerRow fieldName="Target" componentType="RobotIK" value={value}
    target={{ kind: 'component', componentType: 'Drive' }} viewer={f.viewer} nodePath="Cell/Owner" onEdit={edit} />);
  expect(screen.getByText('Drive')).toBeTruthy();
  const name = screen.getByRole('button', { name: 'A1' });
  fireEvent.click(name); expect(f.reveal).toHaveBeenCalledWith('Cell/A1', true);
  name.focus(); await userEvent.keyboard('{Enter}'); expect(f.reveal).toHaveBeenCalledTimes(2);
  fireEvent.keyDown(name, { key: 'Delete' });
  expect(edit).toHaveBeenCalledExactlyOnceWith(null);
  expect(value).toEqual(ref('A1'));
});
it('delays hover by 80 ms, cancels on leave, clears on unmount', () => {
  vi.useFakeTimers(); const f = referenceChipFixture();
  const ui = render(<ReferencePickerRow fieldName="Target" value={ref('A1')} target={{ kind: 'node' }}
    viewer={f.viewer} nodePath="Cell/Owner" onEdit={vi.fn()} />);
  const chip = screen.getByRole('group', { name: 'A1 reference' });
  fireEvent.mouseEnter(chip); act(() => vi.advanceTimersByTime(79)); expect(f.highlight).not.toHaveBeenCalled();
  fireEvent.mouseLeave(chip); act(() => vi.advanceTimersByTime(1)); expect(f.highlight).not.toHaveBeenCalled();
  fireEvent.mouseEnter(chip); act(() => vi.advanceTimersByTime(80)); expect(f.highlight).toHaveBeenCalledTimes(1);
  fireEvent.mouseLeave(chip); expect(f.clear).toHaveBeenCalledTimes(1);
  fireEvent.mouseEnter(chip); act(() => vi.advanceTimersByTime(80)); ui.unmount(); expect(f.clear).toHaveBeenCalledTimes(2);
});
it('a readonly row keeps navigation but offers no unlink and opens no search', () => {
  const f = referenceChipFixture(), edit = vi.fn();
  render(<ReferencePickerRow fieldName="Target" value={ref('A1')} target={{ kind: 'node' }}
    viewer={f.viewer} nodePath="Cell/Owner" onEdit={edit} disabled disabledReason="Field is read-only" />);
  expect(screen.queryByRole('button', { name: 'Unlink A1' })).toBeNull();
  fireEvent.keyDown(screen.getByRole('button', { name: 'A1' }), { key: 'Delete' });
  fireEvent.click(screen.getByRole('button', { name: 'Target: choose node' }));
  expect(screen.queryByRole('listbox')).toBeNull(); expect(edit).not.toHaveBeenCalled();
});
