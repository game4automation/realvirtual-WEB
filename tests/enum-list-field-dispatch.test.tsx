// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { applySchema, getStructItemFields, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { printParitySummary, resetParityValidator, validateExtras } from '../src/core/engine/rv-extras-validator';
import { withFieldConstraints } from '../src/core/engine/rv-component-schema-fields';
import { describeComponentType } from '../src/core/engine/rv-component-schema-info';
import { fieldRejection } from '../src/core/hmi/component-commands';
import { classifyInspectorEditors } from '../src/core/hmi/inspector-editor-classifier';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { options, schema, type as componentType } from './fixtures/enum-list-schema';

afterEach(cleanup);

it('only adds editor metadata to top-level arrays of enum strings', () => {
  expect(schema.Colors).toEqual({ type: 'json', enumItems: { options, minItems: 1, maxItems: 3, uniqueItems: true } });
  expect(schema.Repeats.enumItems).toStrictEqual({ options, minItems: 0, uniqueItems: false });
  expect(schema.Colors.enumItems!.options).not.toBe(options);
  expect(Object.isFrozen(schema.Colors.enumItems!.options)).toBe(true);
  expect(schema.Mixed).toEqual({ type: 'json' });
  expect(schema.Groups).toEqual({ type: 'json' });
  expect(getStructItemFields(componentType, 'Groups')).toEqual({ Colors: { type: 'json' } });
  expect(getStructItemFields(componentType, 'Colors')).toBeNull();
});

it.each([[undefined], [null], [['Blue']], ['bad']])('dispatches the schema editor without a registration for %j', async value => {
  const edit = vi.fn();
  render(<FieldRow value={value} fieldName="Colors" descriptor={schema.Colors} componentType={componentType}
    status="consumed" isOverridden={false} onEdit={edit} onReset={vi.fn()} viewer={null} signalStore={null} />);
  // Include the cold import of the lazy editor in the first role lookup.
  const add = await screen.findByRole('button', { name: 'Add Colors' }, { timeout: 10_000 });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(edit).not.toHaveBeenCalled();
  fireEvent.click(add);
  expect(edit).toHaveBeenCalledExactlyOnceWith(Array.isArray(value) ? ['Blue', 'Red'] : ['Red'], true);
});

it('honours the row read-only gate', () => {
  render(<FieldRow value={['Blue']} fieldName="Colors" descriptor={{ ...schema.Colors, readonly: true }}
    status="consumed" isOverridden={false} onEdit={vi.fn()} onReset={vi.fn()} viewer={null} signalStore={null} />);
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Add Colors' })).toBeNull();
  expect(screen.queryByTestId('lazy-panel-loading')).toBeNull();
});

it('flags the fallback editor even if it is only used for missing or null values', () => {
  const classify = (absentEditor: string, nullEditor: string) => classifyInspectorEditors([{
    componentType, schema: { Colors: schema.Colors },
    fields: { Colors: { editor: 'enum-list', absentEditor, nullEditor } },
  }]);
  expect(classify('enum-list', 'enum-list')).toEqual({});
  expect(classify('object', 'enum-list')[`${componentType}.Colors`].rules).toEqual([2]);
  expect(classify('enum-list', 'string')[`${componentType}.Colors`].rules).toEqual([2]);
});

it('keeps the MCP constraint output and runtime JSON representation unchanged', () => {
  registerComponentSchema(componentType, schema);
  const fields = describeComponentType(componentType, null)!.fields;
  const colors = withFieldConstraints(componentType, fields).find(field => field.name === 'Colors');
  expect(colors).toEqual({ name: 'Colors', type: 'string[]', description: '' });
  const instance: Record<string, unknown> = {};
  const Colors = ['Legacy', 'Red'];
  applySchema(instance, schema, { Colors });
  expect(instance.Colors).toEqual(Colors);
  expect(instance.Colors).not.toBe(Colors);
});

it('keeps the existing JSON and struct validator paths separate', () => {
  expect(fieldRejection(componentType, 'Colors', ['Red'], {})).toBeNull();
  expect(fieldRejection(componentType, 'Colors', ['Legacy'], {})).toBeNull();
  expect(fieldRejection(componentType, 'Colors', null, {})).toBe('Expected a JSON value');
  expect(fieldRejection(componentType, 'Groups', [{ Colors: ['Green'] }], {})).toBeNull();
  expect(fieldRejection(componentType, 'Groups', ['Green'], {})).toContain('Expected a struct object');
});

it('keeps array keys consumed in the extras validator and still flags undeclared fields', () => {
  registerComponentSchema(componentType, schema);
  resetParityValidator();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    validateExtras(componentType, { Colors: ['Green', 'Blue'] });
    printParitySummary();
    expect(warn).not.toHaveBeenCalled();
    validateExtras(componentType, { Unknown: ['Green'] });
    printParitySummary();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${componentType}.Unknown`));
  } finally {
    resetParityValidator();
    warn.mockRestore();
  }
});
