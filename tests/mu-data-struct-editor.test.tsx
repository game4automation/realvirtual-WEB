// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MUDataStructListRenderer, StructListRenderer, defaultStructEntry } from '../src/core/hmi/rv-struct-list-field-renderer';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { getRegisteredSchema, getStructItemFields, loadSchemaFromSpec, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { defaultMUDataValue, type MUDataField, type MUDataType } from '../src/core/engine/rv-mu-data-types';
import { startLayoutFixture } from './helpers/start-layout-fixture';

afterEach(cleanup);

function field(Name = 'Field1', Type: MUDataType = 'Text', Default = defaultMUDataValue(Type)): MUDataField {
  return { Name, Type, Default, ShowOnLabel: true };
}

function mount(initial: unknown[], componentType = 'MUData') {
  const writes = vi.fn();
  function Harness() {
    const [rows, setRows] = useState(initial);
    return <MUDataStructListRenderer value={rows} fieldName="Fields" componentType={componentType}
      nodePath="Cell/Template" viewer={null} signalStore={null}
      onEdit={next => { writes(next); setRows(next as unknown[]); }} />;
  }
  render(<Harness />);
  return writes;
}

function input(name = 'Default', index = 0): HTMLInputElement {
  return screen.getByRole('textbox', { name: `Fields[${index}].${name}` }) as HTMLInputElement;
}

function chooseType(type: MUDataType, index = 0) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: `Fields[${index}].Type` }));
  fireEvent.click(screen.getByRole('option', { name: type }));
}

function typeAndCommit(value: string, name = 'Default', index = 0) {
  fireEvent.change(input(name, index), { target: { value } });
  fireEvent.keyDown(input(name, index), { key: 'Enter' });
}

describe('MU data struct editor: declared typeFrom semantics', () => {
  it('registers the Fields presentation without changing its JSON descriptor', async () => {
    const Renderer = fieldRendererRegistry.getRenderer('MUData', 'Fields')!;
    render(<Renderer value={[field()]} fieldName="Fields" componentType="MUData"
      nodePath="Cell/Template" viewer={null} signalStore={null} onEdit={vi.fn()} />);
    expect(await screen.findByRole('textbox', { name: 'Fields[0].Default' })).toBeTruthy();
    // Nullable comes from the schema type array containing "null" (plan-2407).
    expect(getStructItemFields('MUData', 'Fields')!.Default).toEqual({ type: 'json', typeFrom: 'Type', default: null, nullable: true });
  });

  it.each<MUDataType>(['Text', 'Int', 'Float', 'Bool'])('uses the standard %s control', type => {
    const writes = mount([field('Field1', type)]);
    if (type === 'Bool') {
      expect(screen.queryByRole('textbox', { name: 'Fields[0].Default' })).toBeNull();
      fireEvent.click(screen.getByRole('checkbox', { name: 'Fields[0].Default' }));
      expect(writes).toHaveBeenCalledExactlyOnceWith([field('Field1', type, true)]);
    } else {
      expect(input().getAttribute('inputmode')).toBe(type === 'Text' ? null : 'decimal');
      if (type === 'Text') expect(input().maxLength).toBe(256);
      typeAndCommit(type === 'Text' ? 'Code-1' : type === 'Int' ? '17' : '2,75');
      expect(writes).toHaveBeenCalledExactlyOnceWith([field('Field1', type, type === 'Text' ? 'Code-1' : type === 'Int' ? 17 : 2.75)]);
    }
  });

  it.each<MUDataType>(['Text', 'Int', 'Float', 'Bool'])('offers Unset for absent/null %s defaults without writing, and can set/clear a value', type => {
    const { Default: _default, ...withoutDefault } = field('Field1', type);
    const writes = mount([withoutDefault, { ...withoutDefault, Name: 'Field2', Default: null }]);
    const role = type === 'Bool' ? 'checkbox' : 'textbox';
    expect(screen.queryByRole(role, { name: 'Fields[0].Default' })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Fields[0].Default state' }).textContent).toBe('Unset');
    expect(screen.getByRole('combobox', { name: 'Fields[1].Default state' }).textContent).toBe('Unset');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(writes).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Fields[0].Default state' }));
    fireEvent.click(screen.getByRole('option', { name: 'Value' }));
    expect(writes).toHaveBeenLastCalledWith([field('Field1', type), { ...withoutDefault, Name: 'Field2', Default: null }]);
    expect(screen.getByRole(role, { name: 'Fields[0].Default' })).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Fields[0].Default state' }));
    fireEvent.click(screen.getByRole('option', { name: 'Unset' }));
    expect(writes).toHaveBeenLastCalledWith([
      { ...withoutDefault, Default: null }, { ...withoutDefault, Name: 'Field2', Default: null },
    ]);
    chooseType(type === 'Text' ? 'Int' : 'Text');
    expect(writes.mock.lastCall![0][0].Default).toBeNull();
  });

  it('never offers raw JSON for an unknown or absent selector', () => {
    const writes = mount([{ ...field(), Type: 'Date', Default: { raw: 1 } }, { Name: 'Field2', Default: null }]);
    expect(screen.queryByRole('textbox', { name: 'Fields[0].Default' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Fields[1].Default' })).toBeNull();
    expect(screen.getAllByText('Choose a valid Type first.')).toHaveLength(2);
    expect(writes).not.toHaveBeenCalled();
  });

  const types: MUDataType[] = ['Text', 'Int', 'Float', 'Bool'];
  const values = { Text: 'old', Int: 123, Float: 123.5, Bool: true };
  for (const from of types) for (const to of types.filter(type => type !== from)) {
    it(`${from} -> ${to} converts Default in the same callback`, () => {
      const writes = mount([field('Field1', from, values[from])]);
      chooseType(to);
      const expected = from === 'Int' && to === 'Float' ? 123 : defaultMUDataValue(to);
      expect(writes).toHaveBeenCalledExactlyOnceWith([field('Field1', to, expected)]);
      if (to === 'Bool') {
        expect((screen.getByRole('checkbox', { name: 'Fields[0].Default' }) as HTMLInputElement).checked).toBe(expected);
      } else expect(input().value).toBe(String(expected));
    });
  }

  it('discards a pending default draft when Type changes, also Int -> Float', () => {
    const writes = mount([field('Field1', 'Int', 12)]);
    fireEvent.change(input(), { target: { value: '99.5' } });
    chooseType('Float');
    expect(input().value).toBe('12');
    fireEvent.blur(input());
    expect(writes).toHaveBeenCalledExactlyOnceWith([field('Field1', 'Float', 12)]);
  });
});

describe('MU data struct editor: blocking rules at the input', () => {
  it('renders Fields: [null] with an error and removes it only on request', () => {
    const writes = mount([null]);
    expect(screen.getByRole('alert').textContent).toContain('Stored entry null');
    expect(screen.getByRole('button', { name: 'replace Fields entry 1' })).toBeTruthy();
    expect(writes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'remove Fields entry 1' }));
    expect(writes).toHaveBeenCalledExactlyOnceWith([]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([{ row: null }, { row: 17 }, { row: 'invalid' }, { row: [] }])('shows invalid stored row $row unchanged until explicitly replaced', ({ row: invalid }) => {
    const writes = mount([invalid, field('Field1')]);
    expect(screen.getByRole('alert').textContent).toContain(`Stored entry ${JSON.stringify(invalid)}`);
    expect(screen.getByRole('alert').textContent).toContain('expected an object');
    expect(screen.queryByRole('textbox', { name: 'Fields[0].Default' })).toBeNull();
    expect((screen.getByTestId('struct-duplicate-0') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.blur(input('Name', 1));
    expect(writes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'replace Fields entry 1' }));
    expect(writes).toHaveBeenCalledExactlyOnceWith([{ ...field('Field2'), Default: null }, field('Field1')]);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(input('Name').value).toBe('Field2');
  });

  it('can remove an invalid row and validate/add fields beside one without dereferencing it', () => {
    const writes = mount([null, field('Field1')]);
    typeAndCommit('Code', 'Name', 1);
    expect(writes).toHaveBeenLastCalledWith([null, field('Code')]);
    fireEvent.click(screen.getByTestId('struct-add'));
    expect(writes).toHaveBeenLastCalledWith([null, field('Code'), { ...field('Field1'), Default: null }]);
    fireEvent.click(screen.getByTestId('struct-remove-0'));
    expect(writes).toHaveBeenLastCalledWith([field('Code'), { ...field('Field1'), Default: null }]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows an invalid row read-only when no commit callback exists', () => {
    render(<MUDataStructListRenderer value={[null]} fieldName="Fields" componentType="MUData"
      nodePath="Cell/Template" viewer={null} signalStore={null} />);
    expect(screen.getByRole('alert').textContent).toContain('Stored entry null');
    // The label's help icon (plan-2446 HintIcon) edits nothing and stays readable (inspector-editors 8).
    const help = screen.getByRole('button', { name: 'About Fields' });
    expect(help.hasAttribute('disabled')).toBe(false);
    for (const button of screen.getAllByRole('button')) if (button !== help) expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it.each(['', '1Code', 'Code-1', 'Code space', 'Code.dot'])('refuses invalid name %j', name => {
    const writes = mount([field()]);
    typeAndCommit(name, 'Name');
    expect(input('Name').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert').textContent).toBe('Fields[0].Name: Starts with a letter or underscore, then letters, digits or underscores');
    expect(writes).not.toHaveBeenCalled();
  });

  it('refuses duplicate names and commits a corrected identifier on blur', () => {
    const writes = mount([field('Code'), field('Other')]);
    typeAndCommit('Code', 'Name', 1);
    expect(screen.getByRole('alert').textContent).toContain('unique');
    expect(writes).not.toHaveBeenCalled();
    fireEvent.change(input('Name', 1), { target: { value: '_Code2' } });
    fireEvent.blur(input('Name', 1));
    expect(writes).toHaveBeenCalledExactlyOnceWith([field('Code'), field('_Code2')]);
  });

  it('refuses text beyond 256 and keeps the draft until corrected', () => {
    const writes = mount([field()]);
    typeAndCommit('x'.repeat(257));
    expect(screen.getByRole('alert').textContent).toContain('256');
    expect(input().value).toHaveLength(257);
    expect(writes).not.toHaveBeenCalled();
    typeAndCommit('x'.repeat(256));
    expect(writes).toHaveBeenCalledExactlyOnceWith([field('Field1', 'Text', 'x'.repeat(256))]);
  });

  it.each<[MUDataType, string]>([['Int', '1.5'], ['Int', 'NaN'], ['Float', 'Infinity'], ['Float', '1e999']])('%s refuses %s without rounding/coercing', (type, draft) => {
    const writes = mount([field('Field1', type, 4)]);
    typeAndCommit(draft);
    fireEvent.blur(input());
    expect(input().value).toBe(draft);
    expect(input().getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(writes).not.toHaveBeenCalled();
    typeAndCommit('5');
    fireEvent.blur(input());
    expect(writes).toHaveBeenCalledExactlyOnceWith([field('Field1', type, 5)]);
  });

  it('keeps incomplete numeric drafts local and normalizes a trailing separator on explicit commit', () => {
    const writes = mount([field('Field1', 'Float', 4)]);
    fireEvent.change(input(), { target: { value: '-' } });
    expect(writes).not.toHaveBeenCalled();
    fireEvent.change(input(), { target: { value: '1,' } });
    expect(writes).not.toHaveBeenCalled();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(input().value).toBe('1');
    expect(writes).toHaveBeenCalledExactlyOnceWith([field('Field1', 'Float', 1)]);
  });

  it('shows an invalid stored integer unchanged until explicitly replaced', () => {
    const writes = mount([field('Field1', 'Int', 1.5)]);
    expect(input().value).toBe('1.5');
    expect(screen.getAllByRole('alert').some(alert => alert.textContent?.includes('Stored value 1.5'))).toBe(true);
    fireEvent.blur(input());
    expect(writes).not.toHaveBeenCalled();
    typeAndCommit('2');
    expect(writes).toHaveBeenCalledExactlyOnceWith([field('Field1', 'Int', 2)]);
  });
});

describe('MU data struct editor: list operations, access and history', () => {
  it('keeps a named field draft when appending another field', () => {
    const writes = mount([field('Field1', 'Int', 1)]);
    const draft = input();
    fireEvent.change(draft, { target: { value: '99' } });
    fireEvent.click(screen.getByTestId('struct-add'));
    expect(writes).toHaveBeenCalledExactlyOnceWith([field('Field1', 'Int', 1), { ...field('Field2'), Default: null }]);
    expect(input()).toBe(draft);
    expect(input().value).toBe('99');
    expect(screen.queryByText(/Pending drafts were discarded/)).toBeNull();
    fireEvent.keyDown(input(), { key: 'Enter' });
    expect(writes).toHaveBeenLastCalledWith([field('Field1', 'Int', 99), { ...field('Field2'), Default: null }]);
  });

  it('discards a default draft on external reorder and undo even when Type and Default stay equal', () => {
    const onEdit = vi.fn();
    const a = field('Field1', 'Int', 1), b = field('Field2', 'Int', 1);
    const props = { fieldName: 'Fields', componentType: 'MUData', nodePath: 'Cell/Template',
      viewer: null, signalStore: null, onEdit };
    const { rerender } = render(<MUDataStructListRenderer {...props} value={[a, b]} />);
    fireEvent.change(input(), { target: { value: '99' } });
    expect(input().value).toBe('99');
    // History may reconstruct objects; identity cannot depend on object reference.
    rerender(<MUDataStructListRenderer {...props} value={[{ ...b }, { ...a }]} />);
    expect(input('Name').value).toBe('Field2');
    expect(input().value).toBe('1'); expect(input('Default', 1).value).toBe('1');
    expect(screen.getByRole('status').textContent).toContain('Pending drafts were discarded');
    fireEvent.blur(input());
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.change(input(), { target: { value: '88' } });
    rerender(<MUDataStructListRenderer {...props} value={[{ ...a }, { ...b }]} />);
    expect(input('Name').value).toBe('Field1'); expect(input().value).toBe('1');
    fireEvent.blur(input()); expect(onEdit).not.toHaveBeenCalled();
    typeAndCommit('7');
    expect(onEdit).toHaveBeenCalledExactlyOnceWith([field('Field1', 'Int', 7), b]);
  });

  it('authors the first field from an empty list with complete schema defaults', () => {
    const writes = mount([]);
    fireEvent.click(screen.getByTestId('struct-add'));
    expect(writes).toHaveBeenCalledExactlyOnceWith([{ ...field(), Default: null }]);
    expect(input('Name').value).toBe('Field1');
    expect(screen.getByRole('combobox', { name: 'Fields[0].Default state' }).textContent).toBe('Unset');
    expect((screen.getByRole('checkbox', { name: 'Fields[0].ShowOnLabel' }) as HTMLInputElement).checked).toBe(true);
  });

  it('adds the next free FieldN, duplicates with a fresh name, removes and reorders', () => {
    const writes = mount([field('Field1'), field('Field3', 'Int', 7)], 'MUData_2');
    expect(defaultStructEntry(getStructItemFields('MUData', 'Fields')!, [{ ...field('Field1') }, { ...field('Field3') }], 'Name')).toEqual({ ...field('Field2'), Default: null });
    fireEvent.click(screen.getByTestId('struct-add'));
    expect(writes).toHaveBeenLastCalledWith([field('Field1'), field('Field3', 'Int', 7), { ...field('Field2'), Default: null }]);
    fireEvent.click(screen.getByTestId('struct-up-2'));
    expect(writes).toHaveBeenLastCalledWith([field('Field1'), { ...field('Field2'), Default: null }, field('Field3', 'Int', 7)]);
    fireEvent.click(screen.getByTestId('struct-down-0'));
    expect(writes).toHaveBeenLastCalledWith([{ ...field('Field2'), Default: null }, field('Field1'), field('Field3', 'Int', 7)]);
    fireEvent.click(screen.getByTestId('struct-duplicate-2'));
    expect(writes).toHaveBeenLastCalledWith([{ ...field('Field2'), Default: null }, field('Field1'), field('Field3', 'Int', 7), field('Field4', 'Int', 7)]);
    fireEvent.click(screen.getByTestId('struct-remove-1'));
    expect(writes).toHaveBeenLastCalledWith([{ ...field('Field2'), Default: null }, field('Field3', 'Int', 7), field('Field4', 'Int', 7)]);
  });

  it('disables Add and Duplicate at 32 fields; removing re-enables Add', () => {
    const writes = mount(Array.from({ length: 32 }, (_, i) => field(`Field${i + 1}`)));
    expect((screen.getByTestId('struct-add') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('struct-duplicate-0') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('struct-add'));
    expect(writes).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('struct-remove-0'));
    expect((screen.getByTestId('struct-add') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByTestId('struct-add'));
    expect(writes.mock.lastCall![0]).toHaveLength(32);
    expect(writes.mock.lastCall![0][31].Name).toBe('Field1');
  });

  it('discards drafts before list reordering and on node selection changes', () => {
    const writes = mount([field('Field1', 'Int', 1), field('Field2', 'Int', 2)]);
    fireEvent.change(input(), { target: { value: '99' } });
    fireEvent.click(screen.getByTestId('struct-down-0'));
    expect(input().value).toBe('2');
    fireEvent.blur(input());
    expect(writes).toHaveBeenCalledTimes(1);
    cleanup();
    const onEdit = vi.fn();
    const props = { value: [field('Field1', 'Int', 1)], fieldName: 'Fields', componentType: 'MUData', viewer: null, signalStore: null, onEdit };
    const { rerender } = render(<MUDataStructListRenderer {...props} nodePath="Cell/A" />);
    fireEvent.change(input(), { target: { value: '99' } });
    rerender(<MUDataStructListRenderer {...props} nodePath="Cell/B" />);
    expect(input().value).toBe('1');
    fireEvent.blur(input());
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('has no editable controls without a row commit callback', () => {
    render(<MUDataStructListRenderer value={[field()]} fieldName="Fields" componentType="MUData"
      nodePath="Cell/Template" viewer={null} signalStore={null} />);
    expect(screen.queryByRole('textbox')).toBeNull();
    // Disclosures and the label's help icon (plan-2446) stay operable; every editing button is disabled.
    const help = screen.getByRole('button', { name: 'About Fields' });
    for (const button of screen.getAllByRole('button')) {
      expect((button as HTMLButtonElement).disabled).toBe(!button.hasAttribute('aria-expanded') && button !== help);
    }
  });

  it('honors the schema readonly gate even when a callback is supplied', () => {
    const previousSchema = getRegisteredSchema('CollisionShapeSet') ?? loadSchemaFromSpec('CollisionShapeSet');
    registerComponentSchema('CollisionShapeSet', { Shapes: { type: 'json', readonly: true } });
    const onEdit = vi.fn();
    try {
      render(<StructListRenderer value={[defaultStructEntry(getStructItemFields('CollisionShapeSet', 'Shapes')!)]}
        fieldName="Shapes" componentType="CollisionShapeSet" nodePath="Cell/Shapes" viewer={null} signalStore={null} onEdit={onEdit} />);
      expect(screen.queryByRole('textbox')).toBeNull();
      fireEvent.click(screen.getByTestId('struct-add'));
      expect(onEdit).not.toHaveBeenCalled();
    } finally {
      // Restore the schema rather than leaking a readonly test fixture to other tests.
      registerComponentSchema('CollisionShapeSet', previousSchema);
    }
  });

  it('the readOnlyLive section bypasses the registered MU data renderer', () => {
    const onFieldEdit = vi.fn();
    render(<ComponentSection nodePath="Cell/Template" componentType="MUData" data={{ Fields: [field()] }}
      overriddenFields={new Set()} consumedOnly={false} readOnlyLive onFieldEdit={onFieldEdit}
      onFieldReset={() => {}} onResetComponent={() => {}} viewer={null} signalStore={null} />);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByTestId('struct-add')).toBeNull();
    expect(onFieldEdit).not.toHaveBeenCalled();
  });

  it('records Type and Default as one real document undo step and redoes both', async () => {
    const { viewer, doc, owner } = await startLayoutFixture();
    const initial = [field('Field1', 'Text', 'old')];
    owner.userData.realvirtual.MUData = { Fields: initial };
    const pending: Promise<void>[] = [];
    const onEdit = vi.fn((next: unknown) => {
      pending.push(doc.setFieldAwaited('Cell/Layout', 'MUData', 'Fields', next, owner.userData.realvirtual.MUData.Fields));
    });
    const props = { fieldName: 'Fields', componentType: 'MUData', nodePath: 'Cell/Layout', viewer, signalStore: null, onEdit };
    const { rerender } = render(<MUDataStructListRenderer {...props} value={initial} />);
    try {
      chooseType('Bool');
      await act(async () => { await Promise.all(pending); });
      expect(onEdit).toHaveBeenCalledExactlyOnceWith([field('Field1', 'Bool', false)]);
      expect(doc.ops).toHaveLength(1);
      expect(owner.userData.realvirtual.MUData.Fields).toEqual([field('Field1', 'Bool', false)]);
      rerender(<MUDataStructListRenderer {...props} value={owner.userData.realvirtual.MUData.Fields} />);
      expect(screen.getByRole('checkbox', { name: 'Fields[0].Default' })).toBeTruthy();
      await act(async () => { await doc.undo(); });
      expect(owner.userData.realvirtual.MUData.Fields).toEqual(initial);
      expect(doc.getSnapshot().undoLabel).toBeNull();
      rerender(<MUDataStructListRenderer {...props} value={owner.userData.realvirtual.MUData.Fields} />);
      expect(input().value).toBe('old');
      await act(async () => { await doc.redo(); });
      expect(owner.userData.realvirtual.MUData.Fields).toEqual([field('Field1', 'Bool', false)]);
    } finally { doc.dispose(); }
  });
});
