// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Box } from '@mui/material';
import { Object3D } from 'three';
import MUDataJsonField from '../src/core/hmi/rv-mu-data-json-fields';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { registerMUDataFieldRenderers } from '../src/core/hmi/rv-mu-data-field-renderers';
import '../src/core/engine/rv-mu-data';
import type { FieldRendererProps } from '../src/core/hmi/rv-field-renderer-registry';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { inspectorLayoutSx } from '../src/core/hmi/rv-inspector-row';
import { JSON_EDITOR_LS_KEY } from '../src/core/engine/rv-dev-load-flags';
import { resetJsonFieldRegistryForTest } from '../src/core/hmi/json-editor/rv-json-field-context';

let previousFlag: string | null;
beforeEach(() => {
  previousFlag = localStorage.getItem(JSON_EDITOR_LS_KEY);
  localStorage.setItem(JSON_EDITOR_LS_KEY, '0');
  setActiveEditTarget({ available: true, documentKey: {}, withTransaction: async (_label, fn) => { await fn(); } } as EditTarget);
});
afterEach(() => {
  cleanup(); setActiveEditTarget(null); resetJsonFieldRegistryForTest(); vi.restoreAllMocks();
  if (previousFlag === null) localStorage.removeItem(JSON_EDITOR_LS_KEY);
  else localStorage.setItem(JSON_EDITOR_LS_KEY, previousFlag);
});

// Keep the renderer's document/address boundary, as in mu-data-json-inspector.test.tsx.
function mount(initial: string, extra: Partial<FieldRendererProps> = {}) {
  const writes = vi.fn();
  const nodes = new Map<string, Object3D>();
  const addresses = new WeakMap<Object3D, string>();
  const viewer = { documentOpenId: 1, registry: {
    getNode: (path: string) => {
      let node = nodes.get(path);
      if (!node) {
        node = new Object3D(); node.userData.realvirtual = { MUData: {} };
        nodes.set(path, node); addresses.set(node, `#${node.uuid}`);
      }
      return node;
    },
    getAddressForNode: (node: Object3D) => addresses.get(node) ?? null,
  }, on: () => () => {} } as unknown as NonNullable<FieldRendererProps['viewer']>;
  const props: FieldRendererProps = { value: initial, fieldName: 'Data', componentType: 'MUData', nodePath: 'Cell/Part',
    viewer, signalStore: null, data: { Data: initial },
    onEdit: value => writes(value), ...extra };
  const view = render(<Box sx={{ width: 360, ...inspectorLayoutSx(360) }}><MUDataJsonField {...props} /></Box>);
  return { ...view, writes };
}
const input = (name: string) => screen.getByRole('textbox', { name }) as HTMLInputElement;
const change = (name: string, value: string) => fireEvent.change(input(name), { target: { value } });
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const dataField = () => screen.getByLabelText('Data field');
function draft() {
  click('JSON');
  const text = input('Data (JSON)').value;
  click('Fields');
  return JSON.parse(text);
}

it('keeps scalar values and removal controls readable in a narrow Inspector', () => {
  const f = mount('{"sku":"A","qty":4}');
  expect(within(dataField()).queryAllByRole('alert')).toHaveLength(0);
  const sku = input('Data.sku');
  expect(sku.value).toBe('A'); expect(sku.checkVisibility()).toBe(true);
  expect(sku.getBoundingClientRect().width).toBeGreaterThanOrEqual(120);
  const qty = input('Data.qty').getBoundingClientRect();
  const remove = screen.getByRole('button', { name: 'Remove qty' }).getBoundingClientRect();
  expect(remove.left).toBeGreaterThan(qty.right);
  expect(screen.queryByRole('button', { name: 'Remove items' })).toBeNull();
  expect(f.writes).not.toHaveBeenCalled();
});

it('edits and removes table rows and commits the whole array only on Apply', async () => {
  const f = mount('{"sku":"A","qty":4,"items":[{"sku":"B","qty":1}]}');
  const table = f.container.querySelector<HTMLElement>('[data-json-table="items"]')!;
  expect(table).not.toBeNull();
  change('Data.items[0].sku', 'C'); change('Data.items[0].qty', '2');
  expect(draft()).toEqual({ sku: 'A', qty: 4, items: [{ sku: 'C', qty: 2 }] });
  expect(f.writes).not.toHaveBeenCalled();
  await act(async () => { click('Apply Data'); });
  expect(f.writes).toHaveBeenCalledExactlyOnceWith('{"sku":"A","qty":4,"items":[{"sku":"C","qty":2}]}');
  click('Remove items row 1');
  expect(draft()).toEqual({ sku: 'A', qty: 4, items: [] });
  expect(f.container.querySelector('[data-json-table]')).toBeNull();
  expect(screen.getByText('[0] — Edit in JSON view')).toBeTruthy();
  expect(f.writes).toHaveBeenCalledTimes(1);
});

it('infers a table and first-seen columns from scalar object rows without a schema', () => {
  const f = mount('{"items":[{"sku":"A","qty":3},{"sku":"B","qty":1}]}');
  const table = f.container.querySelector<HTMLElement>('[data-json-table="items"]')!;
  expect(table.querySelectorAll('tbody tr')).toHaveLength(2);
  expect(within(table).getAllByRole('columnheader').map(header => header.textContent)).toEqual(['sku', 'qty', '']);
  expect(input('Data.items[0].sku').value).toBe('A'); expect(input('Data.items[1].qty').value).toBe('1');
  click('Add items row'); expect(draft().items[2]).toEqual({ sku: '', qty: 0 });
  expect(f.writes).not.toHaveBeenCalled();
});

it('keeps additional columns in first-seen order and edits boolean cells by value type', () => {
  const f = mount('{"items":[{"sku":"A","qty":3,"active":false},{"sku":"B","qty":1,"note":null}]}');
  const table = f.container.querySelector<HTMLElement>('[data-json-table="items"]')!;
  expect(within(table).getAllByRole('columnheader').map(header => header.textContent)).toEqual(['sku', 'qty', 'active', 'note', '']);
  fireEvent.click(within(table).getByRole('checkbox', { name: 'Data.items[0].active' }));
  expect(draft().items[0].active).toBe(true);
});

it.each([
  ['{"tags":["a","b"]}', '[2] — Edit in JSON view'],
  ['{"tags":[]}', '[0] — Edit in JSON view'],
  ['{"tags":[{"sku":"A"},1]}', '[2] — Edit in JSON view'],
  ['{"tags":[{"nested":{}}]}', '[1] — Edit in JSON view'],
])('keeps unsupported list shapes as read-only summaries: %s', (initial, summary) => {
  const f = mount(initial);
  expect(f.container.querySelector('[data-json-table]')).toBeNull();
  expect(screen.getByText(summary)).toBeTruthy();
});



it('retains valid array numbers through incomplete input and parses decimals without NaN', () => {
  const f = mount('{"items":[{"sku":"A","qty":3},{"sku":"B","qty":1}]}');
  const table = f.container.querySelector<HTMLElement>('[data-json-table="items"]')!;
  change('Data.items[0].qty', '-'); change('Data.items[1].sku', 'C');
  expect(input('Data.items[0].qty').value).toBe('-');
  expect(draft().items).toEqual([{ sku: 'A', qty: 3 }, { sku: 'C', qty: 1 }]);
  change('Data.items[0].qty', '2.5');
  expect(draft().items[0].qty).toBe(2.5);
  change('Data.items[0].qty', '1e');
  expect(draft().items[0].qty).toBe(2.5);
  expect(table.getBoundingClientRect().right).toBeLessThanOrEqual(f.container.firstElementChild!.getBoundingClientRect().right);
  expect(table.scrollWidth).toBeLessThanOrEqual(table.clientWidth + 1);
  expect(f.writes).not.toHaveBeenCalled();
});

it('Add row copies only the last row keys with empty values of the same type', () => {
  mount('{"items":[{"firstOnly":"old"},{"sku":"A","qty":3,"active":true,"note":null}]}');
  click('Add items row');
  expect(draft().items[2]).toEqual({ sku: '', qty: 0, active: false, note: null });
});

it('does not transfer an incomplete number to the next row when removing a row', () => {
  mount('{"items":[{"sku":"A","qty":3},{"sku":"B","qty":1}]}');
  change('Data.items[0].qty', '-'); click('Remove items row 1');
  expect(input('Data.items[0].sku').value).toBe('B');
  expect(input('Data.items[0].qty').value).toBe('1');
  expect(draft().items).toEqual([{ sku: 'B', qty: 1 }]);
});

it('disables table and row controls while Apply is pending', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const writes = vi.fn(() => ({ ok: true, done: pending }));
  const f = mount('{"items":[{"sku":"A","qty":1}]}', { onEdit: writes });
  change('Data.items[0].sku', 'B'); click('Apply Data');
  expect(dataField().getAttribute('aria-busy')).toBe('true');
  for (const control of dataField().querySelectorAll<HTMLInputElement | HTMLButtonElement>('input, button')) expect(control.disabled).toBe(true);
  // A disabled input takes no typing in a browser; the buttons are clicked anyway to prove they do nothing.
  click('Add items row'); click('Remove items row 1');
  expect(writes).toHaveBeenCalledTimes(1);
  await act(async () => { finish(); });
  expect(input('Data.items[0].sku').value).toBe('B');
  expect(f.container.querySelector('[data-json-missing]')).toBeNull();
});

it('starts text and number values at the same x with the same inner padding, in rows and in table cells', () => {
  mount('{"sku":"A","qty":4,"items":[{"sku":"B","qty":1}]}');
  const left = (name: string) => Math.round(input(name).getBoundingClientRect().left);
  const padding = (name: string) => getComputedStyle(input(name)).paddingLeft;
  expect(left('Data.sku')).toBe(left('Data.qty'));
  expect(padding('Data.sku')).toBe(padding('Data.qty'));
  expect(padding('Data.items[0].sku')).toBe(padding('Data.items[0].qty'));
  expect(getComputedStyle(input('Data.sku')).textAlign).toBe(getComputedStyle(input('Data.qty')).textAlign);
});

it('gives a table the full width of the field block, under its key', () => {
  const f = mount('{"sku":"A","qty":4,"items":[{"sku":"B","qty":1}]}');
  const table = f.container.querySelector('[data-json-table="items"]')!.getBoundingClientRect();
  const scalar = input('Data.sku').getBoundingClientRect();
  // The table starts left of the scalar value column (it does not sit inside that column) and is wider than it.
  expect(table.left).toBeLessThan(scalar.left);
  expect(table.width).toBeGreaterThan(scalar.width * 1.5);
  expect(input('Data.items[0].sku').getBoundingClientRect().width).toBeGreaterThan(60);
  expect(screen.getByRole('button', { name: 'Remove items' })).toBeTruthy();
});

it.each([false, true])('shows no Schema row for old MUData extras (live=%s)', readOnlyLive => {
  registerMUDataFieldRenderers();
  const view = render(<ComponentSection nodePath="Cell/Part" componentType="MUData"
    data={{ Data: '{"a":1}', Schema: '{broken', LabelPaths: [] }}
    overriddenFields={new Set()} consumedOnly={false} readOnlyLive={readOnlyLive}
    onFieldEdit={vi.fn()} onFieldReset={() => {}} onResetComponent={() => {}} viewer={null} signalStore={null} />);
  expect(view.container.querySelector('[data-field="Schema"]')).toBeNull();
  expect(screen.queryByText('Schema')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Apply Schema' })).toBeNull();
});
