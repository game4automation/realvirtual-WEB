// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { FieldRow, type FieldRowProps } from '../src/core/hmi/rv-field-row';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { structuredDraftCount } from '../src/core/hmi/json-editor/RvStructuredField';
import { schema, type as componentType } from './fixtures/enum-list-schema';

let documentKey: object;
function openDocument() {
  documentKey = {};
  setActiveEditTarget({ available: true, documentKey } as EditTarget);
}
beforeEach(openDocument);
afterEach(() => { cleanup(); setActiveEditTarget(null); });

const row = (value: unknown, onEdit: () => unknown, nodePath = 'First', component = componentType, fieldName = 'Colors') =>
  <FieldRow {...{ fieldName, value, nodePath, onEdit }} componentType={component} descriptor={schema.Colors}
    status="consumed" isOverridden={false} onReset={vi.fn()} viewer={null} signalStore={null} />;
const values = () => screen.queryAllByRole('combobox').map(input => input.textContent);
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('keeps a dirty draft with its original node, component, field and document', async () => {
  const original = vi.fn(), other = vi.fn();
  const stored = ['badA', 'badB', 'Blue'];
  const view = render(row(stored, original));
  await screen.findByRole('combobox', { name: 'Colors 1' });
  click('Remove Colors 1');
  expect(values()).toEqual(['badB', 'Blue']);
  for (const next of [row(stored, other, 'Second'), row(stored, other, 'First', 'Another'),
    row(stored, other, 'First', componentType, 'Other')]) {
    view.rerender(next);
    expect(values()).toEqual(stored);
  }
  view.rerender(row(stored, original));
  expect(values()).toEqual(['badB', 'Blue']);
  act(openDocument);
  view.rerender(row(stored, other));
  expect(values()).toEqual(stored);
  click('Remove Colors 1');
  expect(other).not.toHaveBeenCalled();
  click('Remove Colors 1');
  await waitFor(() => expect(structuredDraftCount(documentKey)).toBe(0));
  expect(values()).toEqual(['Blue']);
  expect(other).toHaveBeenCalledExactlyOnceWith(['Blue'], true);
  expect(original).not.toHaveBeenCalled();
});

function station() {
  const node = new Object3D();
  node.userData.realvirtual = { [componentType]: { Colors: ['Red'] } };
  return node;
}

function viewerRow() {
  const target = { node: station(), address: '#part' as string | null };
  const viewer = {
    documentOpenId: 1, on: vi.fn(),
    registry: { getNode: () => target.node, getAddressForNode: () => target.address },
  };
  const edit = vi.fn();
  const field = (props: Partial<FieldRowProps> = {}) =>
    <FieldRow fieldName="Colors" nodePath="First" componentType={componentType} descriptor={schema.Colors}
      status="consumed" isOverridden={false} onReset={vi.fn()} signalStore={null}
      viewer={viewer as unknown as FieldRowProps['viewer']} value={['Red']} onEdit={edit} {...props} />;
  return { target, viewer, field, edit };
}

it.each(['address', 'node', 'document', 'component'])('refuses a stale %s at the time of the write', async change => {
  const { target, viewer, field, edit } = viewerRow();
  render(field());
  await screen.findByRole('button', { name: 'Add Colors' });
  if (change === 'address') target.address = '#other';
  if (change === 'node') target.node = station(); // same path and address
  if (change === 'document') viewer.documentOpenId++;
  if (change === 'component') delete target.node.userData.realvirtual[componentType];
  click('Add Colors');
  expect(await screen.findByText(change === 'document' ? /original document is unavailable/ : /original component is unavailable/)).toBeTruthy();
  expect(edit).not.toHaveBeenCalled();
  expect(structuredDraftCount(documentKey)).toBe(1);
});

it.each(['missing address', 'schema defaults'])('commits through the row with %s', async mode => {
  const { target, field, edit } = viewerRow();
  if (mode === 'missing address') target.address = null;
  else delete target.node.userData.realvirtual;
  render(field());
  fireEvent.click(await screen.findByRole('button', { name: 'Add Colors' }));
  await waitFor(() => expect(structuredDraftCount(documentKey)).toBe(0));
  expect(edit).toHaveBeenCalledExactlyOnceWith(['Red', 'Green'], true);
});

it('keeps an addressless draft off a replacement at the same path, including across renders', async () => {
  const { target, field, edit } = viewerRow();
  target.address = null;
  const original = target.node;
  const view = render(field({ value: ['badA', 'badB', 'Blue'] }));
  fireEvent.click(await screen.findByRole('button', { name: 'Remove Colors 1' }));
  target.node = station();
  click('Remove Colors 1');
  expect(await screen.findByText(/original component is unavailable/)).toBeTruthy();
  expect(edit).not.toHaveBeenCalled();
  view.rerender(field());
  expect(values()).toEqual(['Red']);
  target.node = original;
  view.rerender(field({ value: ['badA', 'badB', 'Blue'] }));
  expect(values()).toEqual(['Blue']);
  click('Retry');
  await waitFor(() => expect(structuredDraftCount(documentKey)).toBe(0));
  expect(edit).toHaveBeenCalledExactlyOnceWith(['Blue'], true);
});

it.each(['confirm', 'cancel', 'replace', 'rerender'])('keeps the variant candidate pending until resolution (%s)', async action => {
  const { field, edit, target } = viewerRow();
  const onConfirmEdit = vi.fn(), onCancelEdit = vi.fn();
  const value = ['Red', 'Green'];
  edit.mockReturnValue({ ok: false, confirmRequired: true, reason: 'Confirm the field edit to apply and reset.' });
  const view = render(field());
  fireEvent.click(await screen.findByRole('button', { name: 'Add Colors' }));
  expect(edit).toHaveBeenCalledExactlyOnceWith(value, true);
  view.rerender(field({ editState: { kind: 'confirm', value, previous: ['Red'], revision: 1 },
    onConfirmEdit, onCancelEdit }));
  await waitFor(() => expect(screen.getByRole('group', { name: 'Colors' }).getAttribute('aria-busy')).toBe('false'));
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  expect(screen.queryByText(/Not applied/)).toBeNull();
  expect(values()).toEqual(value);
  expect(structuredDraftCount(documentKey)).toBe(1);
  if (action === 'replace' || action === 'rerender') target.node = station();
  if (action === 'rerender') {
    // The replacement already stores the same list. It owns no pending draft.
    target.node.userData.realvirtual[componentType].Colors = value;
    view.rerender(field({ value, editState: { kind: 'confirm', value, previous: ['Red'], revision: 1 },
      onConfirmEdit, onCancelEdit }));
  }
  click(action === 'cancel' ? 'Cancel' : 'Apply and reset');
  if (action === 'replace' || action === 'rerender') {
    expect(await screen.findByText(/original (component|draft) is unavailable/)).toBeTruthy();
    expect(onConfirmEdit).not.toHaveBeenCalled();
    expect(structuredDraftCount(documentKey)).toBe(1);
    return;
  }
  if (action === 'cancel') {
    expect(onCancelEdit).toHaveBeenCalledOnce();
    expect(onConfirmEdit).not.toHaveBeenCalled();
    view.rerender(field());
    expect(values()).toEqual(['Red']);
  } else {
    expect(onConfirmEdit).toHaveBeenCalledOnce();
    view.rerender(field({ editState: { kind: 'applying', revision: 2 } }));
    expect(structuredDraftCount(documentKey)).toBe(1);
    view.rerender(field({ value }));
    expect(values()).toEqual(value);
  }
  expect(structuredDraftCount(documentKey)).toBe(0);
  expect(screen.queryByText(/Not applied/)).toBeNull();
});

it('clears a refusal when the stored list catches up to the candidate', async () => {
  const { field, edit } = viewerRow();
  edit.mockReturnValue(false);
  const view = render(field());
  fireEvent.click(await screen.findByRole('button', { name: 'Add Colors' }));
  expect(await screen.findByText(/Not applied/)).toBeTruthy();
  view.rerender(field({ value: ['Red', 'Green'] }));
  expect(screen.queryByText(/Not applied/)).toBeNull();
  expect(structuredDraftCount(documentKey)).toBe(0);
});

it('follows clean external writes and offers both conflict resolutions for an invalid draft', async () => {
  const edit = vi.fn();
  const view = render(row(['Green'], edit));
  await screen.findByRole('combobox', { name: 'Colors 1' });
  const invalid = ['badA', 'badB', 'Blue'];
  view.rerender(row(invalid, edit));
  expect(values()).toEqual(invalid);
  click('Remove Colors 1');
  view.rerender(row(['Green'], edit));
  expect(values()).toEqual(['badB', 'Blue']);
  expect(screen.getByText(/Value changed elsewhere/)).toBeTruthy();
  click('Take new value');
  expect(values()).toEqual(['Green']);
  view.rerender(row(invalid, edit));
  click('Remove Colors 1');
  view.rerender(row(['Amber'], edit));
  click('Keep draft');
  expect(values()).toEqual(['badB', 'Blue']);
  expect(edit).not.toHaveBeenCalled();
  click('Remove Colors 1');
  await waitFor(() => expect(structuredDraftCount(documentKey)).toBe(0));
  expect(edit).toHaveBeenCalledExactlyOnceWith(['Blue'], true);
});

it('keeps a valid edit unsaved when the original document becomes unavailable', async () => {
  const edit = vi.fn();
  render(row(['Red'], edit));
  await screen.findByRole('button', { name: 'Add Colors' });
  act(() => setActiveEditTarget({ available: false, documentKey } as EditTarget));
  click('Add Colors');
  expect(await screen.findByText(/original document is unavailable/)).toBeTruthy();
  expect(edit).not.toHaveBeenCalled();
  expect(structuredDraftCount(documentKey)).toBe(1);
});

it.each([
  () => false,
  () => ({ ok: false, reason: 'Write refused' }),
  () => ({ ok: true, done: Promise.reject(new Error('Write refused')) }),
])('shows refused writes and keeps the unsaved list until discard', async refuse => {
  render(row(['Red'], refuse));
  await screen.findByRole('button', { name: 'Add Colors' });
  click('Add Colors');
  expect(await screen.findByText(/Not applied.*refused/i)).toBeTruthy();
  expect(values()).toEqual(['Red', 'Green']);
  expect(structuredDraftCount(documentKey)).toBe(1);
  click('Discard');
  expect(values()).toEqual(['Red']);
  expect(structuredDraftCount(documentKey)).toBe(0);
});
