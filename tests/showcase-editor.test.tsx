// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { it, expect, vi, afterEach } from 'vitest';
import { act, render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import { TextListField } from '../src/core/hmi/rv-text-list-editor';
import '../src/core/engine/rv-showcase';
import type { FieldRendererProps } from '../src/core/hmi/rv-field-renderer-registry';
import { FieldEditor } from '../src/core/hmi/rv-field-editors';
import { getRawOdtDef } from '../src/core/engine/rv-component-registry';
// Load the inspector and scene dependencies during collection, outside the first mode's test budget.
import { modelSettingsFixture } from './helpers/model-settings-fixture';
import ModelSettingsGroup from '../src/core/hmi/model-settings/ModelSettingsGroup';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';

it('removes, reorders and refuses a fourth text', () => {
  const onEdit = vi.fn();
  const props: FieldRendererProps = { value: ['One', 'Two', 'Three'], componentType: 'Showcase',
    fieldName: 'TryThis', nodePath: '', viewer: null, signalStore: null, onEdit };
  render(<TextListField {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Move text 2 up' }));
  expect(onEdit).toHaveBeenLastCalledWith(['Two', 'One', 'Three']);
  fireEvent.click(screen.getByRole('button', { name: 'Remove text 2' }));
  expect(onEdit).toHaveBeenLastCalledWith(['One', 'Three']);
  expect((screen.getByRole('button', { name: 'Add text' }) as HTMLButtonElement).disabled).toBe(true);
});

it('adds trimmed text and rejects empty and oversized drafts', () => {
  const onEdit = vi.fn();
  render(<TextListField value={[]} componentType="Showcase" fieldName="TryThis" nodePath="" viewer={null} signalStore={null} onEdit={onEdit} />);
  const input = screen.getByRole('textbox', { name: 'New text' });
  const add = screen.getByRole('button', { name: 'Add text' }) as HTMLButtonElement;
  expect(add.disabled).toBe(true);
  fireEvent.change(input, { target: { value: 'x'.repeat(121) } });
  expect(add.disabled).toBe(true);
  fireEvent.change(input, { target: { value: '  Move robot  ' } });
  expect(add.disabled).toBe(false);
  fireEvent.click(add);
  expect(onEdit).toHaveBeenLastCalledWith(['Move robot']);
});

afterEach(cleanup);
it('uses the schema category selection and rejects fractional order', async () => {
  const properties = getRawOdtDef('Showcase')!.properties!;
  const onChange = vi.fn();
  const { unmount } = render(<FieldEditor fieldType="enum" fieldName="Category" value="" options={properties.Category!.enum as string[]} onChange={onChange} />);
  fireEvent.mouseDown(screen.getByRole('combobox'));
  fireEvent.click(await screen.findByRole('option', { name: 'robotics' }));
  expect(onChange).toHaveBeenLastCalledWith('robotics');
  unmount(); onChange.mockClear();
  render(<FieldEditor fieldType="number" fieldName="Order" value={100} integer min={0} max={9999} onChange={onChange} />);
  const order = screen.getByRole('textbox', { name: 'Order' });
  fireEvent.change(order, { target: { value: '1.5' } });
  fireEvent.keyDown(order, { key: 'Enter' });
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(order, { target: { value: '42' } });
  fireEvent.keyDown(order, { key: 'Enter' });
  expect(onChange).toHaveBeenLastCalledWith(42);
});

it('allows adding text with the keyboard', async () => {
  const onEdit = vi.fn();
  render(<TextListField value={[]} componentType="Showcase" fieldName="TryThis" nodePath="" viewer={null} signalStore={null} onEdit={onEdit} />);
  const input = screen.getByRole('textbox', { name: 'New text' });
  input.focus();
  await userEvent.keyboard('Move robot');
  screen.getByRole('button', { name: 'Add text' }).focus();
  await userEvent.keyboard('{Enter}');
  expect(onEdit).toHaveBeenLastCalledWith(['Move robot']);
});

it.each(['hmi', 'planner'])('adds Showcase from Model settings in %s with document undo/redo', async mode => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['modelSettings.topNode']);
  const f = await modelSettingsFixture();
  const previous = getSceneStore();
  setActiveAssetContext(null); setActiveEditTarget(null);
  (f.viewer.modes as unknown as { setActive(mode: string): void }).setActive(mode);
  const store = new SceneStore(f.viewer);
  setSceneStore(store);
  const view = render(<ModelSettingsGroup viewer={f.viewer} root={f.root} />);
  try {
    // The button effect loads component.addRoot. Let it finish before the DOM waits start.
    await act(async () => { await vi.dynamicImportSettled(); });
    const add = await screen.findByRole('button', { name: 'Add Showcase' });
    await waitFor(() => expect(add.hasAttribute('disabled')).toBe(false));
    fireEvent.click(add);
    await waitFor(() => expect(f.root.userData.realvirtual.Showcase?.Order).toBe(100));
    // Order can appear before the remaining fields and the single history entry are committed.
    await act(async () => { await store.document.whenNoTransaction(); });
    // Root metadata must persist even when this viewer has no simulation services.
    expect(f.root.userData.realvirtual.Showcase).toEqual({ Category: '', Order: 100, Featured: false, TryThis: [], HideDemoNotice: false });
    expect(store.document.opCount).toBe(1);
    await act(async () => { await store.document.undo(); });
    expect(f.root.userData.realvirtual).not.toHaveProperty('Showcase');
    await act(async () => { await store.document.redo(); });
    expect(f.root.userData.realvirtual.Showcase.Order).toBe(100);
  } finally {
    view.unmount(); store.dispose(); setSceneStore(previous!); vi.unstubAllGlobals();
  }
});
