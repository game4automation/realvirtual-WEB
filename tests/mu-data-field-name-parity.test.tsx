// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MUDataStructListRenderer } from '../src/core/hmi/rv-struct-list-field-renderer';
import { getStructItemFields, loadSchemaFromSpec, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { isMUDataFieldName } from '../src/core/engine/rv-mu-data-types';
import { descriptorRejection, fieldRejection } from '../src/core/hmi/component-commands';
import { muDataJsonIssues } from '../src/core/hmi/mu-data-json-context';

afterEach(cleanup);
const field = (Name: string) => ({ Name, Type: 'Text', Default: null, ShowOnLabel: false });
function mount(data = '{}', rows = [field('Good'), field('Other')]) {
  registerComponentSchema('MUData', loadSchemaFromSpec('MUData'));
  const onEdit = vi.fn();
  render(<MUDataStructListRenderer componentType="MUData" fieldName="Fields" value={rows}
    data={{ Data: data }} nodePath="Part" viewer={null} signalStore={null} onEdit={onEdit} />);
  return onEdit;
}
it.each(['a', '_', 'abc_1', 'Z9', '', '1abc', 'a-b', 'a b', 'ä', 'abc\n', 'abc\r\n'])
  ('preserves the legacy decision for %j and shares the command text', name => {
    // Text inputs normalize line breaks; exercise those names as stored values.
    const onEdit = mount('{}', [field(/[\r\n]/.test(name) ? name : 'Good'), field('Other')]);
    const desc = getStructItemFields('MUData', 'Fields')!.Name;
    expect(descriptorRejection(desc, name) === null).toBe(isMUDataFieldName(name));
    if (/[\r\n]/.test(name)) {
      expect(screen.getAllByRole('alert').map(el => el.textContent)).toContain(
        fieldRejection('MUData', 'Fields', [field(name)], { Data: '{}' }));
      expect(onEdit).not.toHaveBeenCalled();
      return;
    }
    const input = screen.getByLabelText('Fields[0].Name');
    fireEvent.change(input, { target: { value: name } });
    fireEvent.keyDown(input, { key: 'Enter' });
    if (isMUDataFieldName(name)) expect(onEdit).toHaveBeenCalled();
    else {
      expect(onEdit).not.toHaveBeenCalled();
      expect(screen.getAllByRole('alert').map(el => el.textContent)).toContain(
        fieldRejection('MUData', 'Fields', [field(name)], { Data: '{}' }));
    }
  });
it('keeps uniqueness and document errors in their existing order', () => {
  const onEdit = mount('{');
  const messageOf = (input: HTMLElement) => {
    const helperId = input.getAttribute('aria-describedby');
    const message = helperId
      ? document.getElementById(helperId)
      : input.closest('.MuiFormControl-root')?.querySelector('[role="alert"]');
    return message?.textContent;
  };
  const input = screen.getByLabelText('Fields[0].Name');
  fireEvent.change(input, { target: { value: 'Other' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(messageOf(input)).toBe('Field names must be unique.');
  fireEvent.change(input, { target: { value: 'Valid' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(messageOf(input)).toBe('Invalid JSON syntax.');
  expect(onEdit).not.toHaveBeenCalled();
});
it('does not preempt name pattern errors with a document error', () => {
  expect(muDataJsonIssues('{}', [field('1abc')]).filter(i => i.severity === 'error')).toEqual([]);
});
it('refuses another subfield while a stored name is invalid, with the name path', () => {
  const stored = [field('1abc')];
  const onEdit = mount('{}', stored);
  const rejected = vi.fn();
  onEdit.mockImplementation(next => {
    const reason = fieldRejection('MUData', 'Fields', next, { Data: '{}' });
    rejected(reason);
    return { ok: false, reason };
  });
  fireEvent.click(screen.getByLabelText('Fields[0].ShowOnLabel'));
  expect(rejected).toHaveBeenCalledWith('Fields[0].Name: Starts with a letter or underscore, then letters, digits or underscores');
  expect(stored).toEqual([field('1abc')]);
});
