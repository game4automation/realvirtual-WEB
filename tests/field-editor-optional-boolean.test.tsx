// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { getFieldDescriptor, loadSchemaFromSpec, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { OptionalBooleanEditor } from '../src/core/hmi/rv-field-editors';

// A test-only ODT type exercises the schema-to-descriptor boundary without changing real fields.
vi.mock('../schema/v1/rv-odt.structure.json', async importOriginal => {
  const { default: odt } = await importOriginal<{ default: typeof import('../schema/v1/rv-odt.structure.json') }>();
  return { default: { ...odt, $defs: { ...odt.$defs, OptionalBooleanFixture: { properties: {
    Optional: { type: 'boolean', unsetLabel: 'Viewer default' },
    Plain: { type: 'boolean' },
    Defaulted: { type: 'boolean', unsetLabel: 'Viewer default', default: true },
  } } } } };
});

beforeAll(() => registerComponentSchema('OptionalBooleanFixture', loadSchemaFromSpec('OptionalBooleanFixture')));
afterEach(cleanup);

function row(value: unknown, fieldName = 'Optional') {
  const onEdit = vi.fn();
  const descriptor = getFieldDescriptor('OptionalBooleanFixture', fieldName);
  render(<FieldRow fieldName={fieldName} value={value} descriptor={descriptor}
    status="consumed" isOverridden={false} onEdit={onEdit} onReset={vi.fn()} viewer={null} signalStore={null} />);
  return onEdit;
}

describe('optional boolean standard editor (plan-2523, 9.9)', () => {
  it('reads the absent-value label and explicit lack of default from the schema', () => {
    expect(getFieldDescriptor('OptionalBooleanFixture', 'Optional')).toMatchObject({ type: 'boolean', unsetLabel: 'Viewer default' });
    expect(getFieldDescriptor('OptionalBooleanFixture', 'Optional')).not.toHaveProperty('default');
  });

  it.each([[undefined, 'Viewer default'], [null, 'Viewer default'], [true, 'On'], [false, 'Off']] as const)(
    'keeps the declared editor for %s and never writes on opening or closing', (value, label) => {
      const onEdit = row(value);
      const select = screen.getByRole('combobox', { name: 'Optional' });
      expect(select.textContent).toBe(label);
      expect(screen.queryByRole('checkbox')).toBeNull();
      fireEvent.keyDown(select, { key: 'ArrowDown' });
      expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Viewer default', 'On', 'Off']);
      expect(screen.getByRole('option', { name: label }).getAttribute('aria-selected')).toBe('true');
      fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
      fireEvent.blur(select);
      expect(onEdit).not.toHaveBeenCalled();
    },
  );

  it.each([['On', true], ['Off', false], ['Viewer default', null]] as const)(
    'commits %s through the row callback as %s (null means remove)', (label, expected) => {
      const onEdit = row(expected === null ? true : undefined);
      fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Optional' }));
      fireEvent.click(screen.getByRole('option', { name: label }));
      expect(onEdit).toHaveBeenCalledExactlyOnceWith(expected);
    },
  );

  it('opens, navigates and selects using only the keyboard', () => {
    const onEdit = row(undefined);
    const select = screen.getByRole('combobox', { name: 'Optional' });
    select.focus();
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    expect(select.getAttribute('aria-expanded')).toBe('true');
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'End' });
    const off = screen.getByRole('option', { name: 'Off' });
    expect(document.activeElement).toBe(off);
    fireEvent.keyDown(off, { key: 'Enter' });
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(false);
  });

  it.each(['Plain', 'Defaulted'])('keeps the checkbox for %s, including absent and null values', field => {
    for (const value of [undefined, null, true, false]) {
      cleanup();
      const onEdit = row(value, field);
      const checkbox = screen.getByRole('checkbox', { name: field }) as HTMLInputElement;
      expect(checkbox.checked).toBe(value ?? (field === 'Defaulted'));
      expect(screen.queryByRole('combobox')).toBeNull();
      expect(onEdit).not.toHaveBeenCalled();
    }
  });

  it('preserves an invalid stored value until explicitly replaced', () => {
    const onEdit = row('invalid authored value');
    expect(screen.getByRole('combobox').textContent).toBe('invalid authored value');
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.mouseDown(screen.getByRole('combobox'));
    fireEvent.click(screen.getByRole('option', { name: 'Off' }));
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(false);
  });

  it('blocks pointer and keyboard interaction when disabled', () => {
    const onChange = vi.fn();
    render(<OptionalBooleanEditor value={null} unsetLabel="Viewer default" ariaLabel="Optional" disabled onChange={onChange} />);
    const select = screen.getByRole('combobox', { name: 'Optional' });
    expect(select.getAttribute('aria-disabled')).toBe('true');
    fireEvent.mouseDown(select);
    fireEvent.keyDown(select, { key: 'ArrowDown' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });
});
