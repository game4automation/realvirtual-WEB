// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { getActiveEditTarget, setActiveEditTarget, type PersistenceTarget } from '../src/core/hmi/rv-edit-target';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { registerUiMeta } from '../src/core/engine/rv-ui-meta';

const type = 'ReferenceNoticeFixture';
const reason = 'The document is not saveable. Save into project to edit references.';
let previous: ReturnType<typeof getActiveEditTarget>;
beforeAll(async () => {
  registerComponentSchema(type, {
    First: { type: 'componentRef', refTarget: 'node' },
    Second: { type: 'componentRef', refTarget: 'node' },
    List: { type: 'componentRefArray', refTarget: 'node' },
  });
  registerUiMeta(type, { fields: { First: { advanced: true }, Second: { advanced: true }, List: { advanced: true } } });
  await loadFieldGroups();
});
const target = (persistsTo: PersistenceTarget) => ({ available: true, persistsTo,
  setField() {}, unsetField() {}, async withTransaction(_label: string, fn: () => Promise<void>) { await fn(); } });
beforeEach(() => { previous = getActiveEditTarget(); localStorage.clear(); });
afterEach(() => { cleanup(); setActiveEditTarget(previous); localStorage.clear(); });
function fixture() {
  const ref = { type: 'ComponentReference', path: 'Cell/Existing', componentType: '' };
  const data = { First: ref, Second: null, List: [ref] }, original = structuredClone(data);
  const onFieldEdit = vi.fn();
  const view = render(<ComponentSection componentType={type} nodePath="Cell/Owner" data={data}
    overriddenFields={new Set()} consumedOnly viewer={null} signalStore={null}
    onFieldEdit={onFieldEdit} onFieldReset={vi.fn()} onResetComponent={vi.fn()} />);
  return { ...view, data, original, onFieldEdit };
}

it('shows one shared notice for multiple scalar/list reference pickers and retains their state', async () => {
  setActiveEditTarget(target('none'));
  const f = fixture();
  const first = await screen.findByRole('button', { name: 'First: choose node' });
  const second = await screen.findByRole('button', { name: 'Second: choose node' });
  const list = await screen.findByRole('button', { name: 'List: add node' });
  const notes = screen.getAllByText(reason);
  expect(notes).toHaveLength(1);
  for (const picker of [first, second, list]) {
    expect((picker as HTMLButtonElement).disabled).toBe(true);
    expect(picker.getAttribute('aria-describedby')).toBe(notes[0].id);
    fireEvent.click(picker);
  }
  expect(screen.getAllByRole('button', { name: 'Existing' })).toHaveLength(2);
  expect(second.textContent).toContain('none');
  expect(screen.queryByRole('listbox')).toBeNull();
  const up = screen.getByRole('button', { name: 'List: move 1 up' }) as HTMLButtonElement;
  expect(up.disabled).toBe(true); fireEvent.click(up);
  expect(f.data).toEqual(f.original); expect(f.onFieldEdit).not.toHaveBeenCalled();
});

it('removes the shared notice and enables the same mounted pickers when the document becomes saveable', async () => {
  setActiveEditTarget(target('none'));
  fixture();
  const first = await screen.findByRole('button', { name: 'First: choose node' });
  expect(screen.getAllByText(reason)).toHaveLength(1);
  act(() => { setActiveEditTarget(target('asset')); });
  expect(screen.queryByText(reason)).toBeNull();
  expect(screen.getByRole('button', { name: 'First: choose node' })).toBe(first);
  expect((first as HTMLButtonElement).disabled).toBe(false);
  expect(first.getAttribute('aria-describedby')).toBeNull();
});

it('has no saveability notice for an initially saveable document', async () => {
  setActiveEditTarget(target('asset'));
  fixture();
  expect((await screen.findByRole('button', { name: 'Second: choose node' })).getAttribute('aria-disabled')).not.toBe('true');
  expect(screen.queryByText(reason)).toBeNull();
});
