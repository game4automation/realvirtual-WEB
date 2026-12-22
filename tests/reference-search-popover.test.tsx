// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReferencePickerRow } from '../src/core/hmi/ReferencePickerRow';
import { ReferenceSearchPopover } from '../src/core/hmi/reference-search-popover';
import type { ReferenceCandidate } from '../src/core/hmi/rv-reference-field';
import { referenceChipFixture } from './helpers/reference-chip-fixture';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
afterEach(cleanup);
it('filters by schema target, offers the sole candidate explicitly and never writes on opening', async () => {
  const f = referenceChipFixture(), edit = vi.fn();
  render(<ReferencePickerRow fieldName="Sensor" value={null} target={{ kind: 'component', componentType: 'Sensor' }}
    viewer={f.viewer} nodePath="Cell/Owner" onEdit={edit} />);
  fireEvent.click(screen.getByRole('button', { name: 'Sensor: choose Sensor' }));
  const suggestion = await screen.findByRole('option', { name: 'Use Sensor' });
  expect(edit).not.toHaveBeenCalled(); expect(screen.queryByRole('option', { name: 'A1' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'All nodes…' })).toBeNull();
  fireEvent.click(suggestion); expect(edit).toHaveBeenCalledExactlyOnceWith({ type: 'ComponentReference', path: 'Sensor', componentType: 'Sensor' });
});
it('exposes an ambiguous reason, supports combobox keys, and Escape closes exactly this search and restores focus', async () => {
  const anchor = document.createElement('button'); document.body.append(anchor);
  const pick = vi.fn(), close = vi.fn(), outerEscape = vi.fn();
  const candidates: ReferenceCandidate[] = [
    { path: 'Twins', label: 'Twins', componentType: '', ambiguous: true, nodeCount: 2 },
    { path: 'Good', label: 'Good', componentType: '' },
  ];
  // Match the owner: closing unmounts the search and releases the modal focus trap.
  const search = () => <div onKeyDown={outerEscape}><ReferenceSearchPopover anchor={anchor} title="Search node" nodeTarget
    candidates={candidates} onPick={pick} onClose={() => {
      close(); ui.rerender(<div onKeyDown={outerEscape} />);
    }} /></div>;
  const ui = render(search());
  const input = screen.getByRole('combobox', { name: 'Search node' });
  const twin = screen.getByRole('option', { name: 'Twins' });
  expect(twin.getAttribute('aria-disabled')).toBe('true'); expect(twin.getAttribute('aria-description')).toContain('not addressable');
  fireEvent.click(twin); expect(pick).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'All nodes…' })).toBeTruthy();
  fireEvent.change(input, { target: { value: 'Twins' } });
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(1));
  fireEvent.keyDown(input, { key: 'Enter' }); expect(pick).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: '' } });
  await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2));
  fireEvent.keyDown(input, { key: 'End' }); fireEvent.keyDown(input, { key: 'Enter' }); expect(pick).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
  await waitFor(() => { expect(screen.queryByRole('listbox')).toBeNull(); expect(document.activeElement).toBe(anchor); });
  close.mockClear(); outerEscape.mockClear(); ui.rerender(search());
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Search node' }), { key: 'Escape' });
  expect(close).toHaveBeenCalledTimes(1); expect(outerEscape).not.toHaveBeenCalled();
  await waitFor(() => { expect(screen.queryByRole('listbox')).toBeNull(); expect(document.activeElement).toBe(anchor); });
  expect(pick).toHaveBeenCalledTimes(1);
  ui.unmount(); anchor.remove();
});
it.each(['node', 'component', 'field', 'document', 'variant'] as const)('closes on %s origin changes and ignores a detached late click', async change => {
  const f = referenceChipFixture(), edit = vi.fn(), previous = getActiveEditTarget();
  const props = { fieldName: 'Target', componentType: 'Fixture', value: null, target: { kind: 'node' as const }, viewer: f.viewer, nodePath: 'Cell/Owner', onEdit: edit };
  const ui = render(<ReferencePickerRow {...props} />);
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Target: choose node' }));
    const option = await screen.findByRole('option', { name: 'A1' });
    if (change === 'node') props.nodePath = 'Cell/A2';
    if (change === 'component') props.componentType = 'Other';
    if (change === 'field') props.fieldName = 'Other';
    if (change === 'document') Object.defineProperty(f.viewer, 'documentOpenId', { value: 2, configurable: true });
    if (change === 'variant') setActiveEditTarget({ ...previous, persistsTo: 'variant', documentKey: {} });
    ui.rerender(<ReferencePickerRow {...props} />);
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
    fireEvent.click(option); expect(edit).not.toHaveBeenCalled();
  } finally { ui.unmount(); setActiveEditTarget(previous); }
});

it('Escape on the opening button also cancels a search whose lazy body has not committed', async () => {
  const f = referenceChipFixture(), edit = vi.fn(), outerEscape = vi.fn();
  render(<div onKeyDown={outerEscape}><ReferencePickerRow fieldName="Target" value={null} target={{ kind: 'node' }}
    viewer={f.viewer} nodePath="Cell/Owner" onEdit={edit} /></div>);
  const trigger = screen.getByRole('button', { name: 'Target: choose node' });
  fireEvent.click(trigger); fireEvent.keyDown(trigger, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  expect(edit).not.toHaveBeenCalled(); expect(outerEscape).not.toHaveBeenCalled();
});
