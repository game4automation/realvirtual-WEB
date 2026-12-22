// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Enum fields render as a dropdown when the SCHEMA says so — not only when the
 * field name happens to be in the hand-kept `ENUM_FIELDS` list.
 *
 * Before 2026-09-07 `FieldRow` guessed the type from the value alone, so every
 * enum rv-odt.json declares outside that list (RibbonRoller.Axis, RibbonSide,
 * SpinMode, TravelAxis, SpeedSource, ...) was a free text box that accepted "Q".
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../src/core/engine/rv-signal-construction';
import '../src/core/engine/rv-robot-ik';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { declaredEditor } from '../src/core/hmi/inspector-editor-classifier';

afterEach(cleanup);

function renderRow(fieldName: string, value: unknown, descriptor?: Parameters<typeof FieldRow>[0]['descriptor']) {
  const onEdit = vi.fn();
  render(
    <FieldRow
      fieldName={fieldName}
      value={value}
      status="consumed"
      isOverridden={false}
      onEdit={onEdit}
      onReset={() => {}}
      viewer={null}
      signalStore={null}
      descriptor={descriptor}
    />,
  );
  return onEdit;
}

describe('FieldRow multiline strings from schema', () => {
  it.each([
    'PLCInputBool', 'PLCInputInt', 'PLCInputFloat', 'PLCInputText',
    'PLCOutputBool', 'PLCOutputInt', 'PLCOutputFloat', 'PLCOutputText',
  ])('uses the declared editor for %s.Comment even without a value', component => {
    const descriptor = loadSchemaFromSpec(component).Comment;
    expect(descriptor).toMatchObject({ type: 'string', format: 'multiline' });
    expect(declaredEditor(descriptor)).toBe('multiline-string');
    const edit = renderRow('Comment', undefined, descriptor);
    const input = screen.getByRole('textbox', { name: 'Comment' });
    expect(input).toBeInstanceOf(HTMLTextAreaElement);
    fireEvent.change(input, { target: { value: 'Line one\nLine two' } });
    fireEvent.blur(input);
    expect(edit).toHaveBeenCalledExactlyOnceWith('Line one\nLine two');
  });
});

describe('FieldRow enum from schema', () => {
  it.each(['FIFO', 'LIFO', 'Priority', 'LegacyStrategy'])('uses the Storage strategy selection for %s without rewriting it on display', async value => {
    const { Storage } = await import('../src/plugins/des/material-flow/Storage');
    const onEdit = renderRow('Strategy', value, Storage.schema.Strategy);
    expect(screen.queryByRole('textbox')).toBeNull();
    const current = value;
    const select = screen.getByRole('combobox');
    expect(select.textContent).toBe(current);
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.mouseDown(select);
    const options = ['FIFO', 'LIFO', 'Priority'];
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(
      value === 'LegacyStrategy' ? [value, ...options] : options,
    );
    const next = current === 'LIFO' ? 'FIFO' : 'LIFO';
    fireEvent.click(screen.getByRole('option', { name: next }));
    expect(onEdit).toHaveBeenCalledExactlyOnceWith(next);
  });

  it('offers the registered TCP default on a Unity export without writing extras on display', () => {
    const data = { DrawGizmos: true };
    const onFieldEdit = vi.fn();
    render(<ComponentSection
      nodePath="Robot" componentType="RobotIK" data={data} overriddenFields={new Set()}
      consumedOnly={true} onFieldEdit={onFieldEdit} onFieldReset={() => {}}
      onResetComponent={() => {}} viewer={null} signalStore={null}
    />);
    const select = screen.getByRole('combobox', { name: 'TcpOrientationSource' });
    expect(screen.getByRole('combobox', { name: 'ToolOffsetConvention' })).toBeTruthy();
    expect(select.textContent).toBe('Flange');
    expect(data).toEqual({ DrawGizmos: true });
    expect(onFieldEdit).not.toHaveBeenCalled();
    fireEvent.mouseDown(select);
    fireEvent.click(screen.getByRole('option', { name: 'TcpNode' }));
    expect(onFieldEdit).toHaveBeenCalledWith('TcpOrientationSource', 'TcpNode');
    expect(onFieldEdit).toHaveBeenCalledTimes(1);
    expect(data).toEqual({ DrawGizmos: true });
  });

  it.each([undefined, null, 'Flange', 'TcpNode'])('uses the standard RobotIK TCP dropdown for %s', value => {
    const descriptor = loadSchemaFromSpec('RobotIK').TcpOrientationSource;
    expect(descriptor.type).toBe('enum');
    expect(descriptor.default).toBe('Flange');
    expect(descriptor.enumMap).toEqual({ Flange: 'Flange', TcpNode: 'TcpNode' });
    const onEdit = renderRow('TcpOrientationSource', value, descriptor);
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.mouseDown(screen.getByRole('combobox'));
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(expect.arrayContaining(['Flange', 'TcpNode']));
    fireEvent.click(screen.getByRole('option', { name: value === 'TcpNode' ? 'Flange' : 'TcpNode' }));
    expect(onEdit).toHaveBeenCalledWith(value === 'TcpNode' ? 'Flange' : 'TcpNode');
  });

  it('renders a schema enum as a Select with the enumMap keys as options', () => {
    const schema = loadSchemaFromSpec('RibbonRoller');
    expect(schema.Axis.type).toBe('enum');
    const onEdit = renderRow('Axis', 'X', schema.Axis);

    const select = screen.getByRole('combobox');
    expect(select.textContent).toBe('X');
    fireEvent.mouseDown(select);
    const names = screen.getAllByRole('option').map(o => o.textContent);
    expect(names).toEqual(['X', 'Y', 'Z']);

    fireEvent.click(screen.getByRole('option', { name: 'Z' }));
    expect(onEdit).toHaveBeenCalledWith('Z');
  });

  it('covers the ribbon enums the ENUM_FIELDS list never knew', () => {
    const schema = loadSchemaFromSpec('RibbonRoller');
    for (const [field, value] of [['RibbonSide', 'Auto'], ['SpinMode', 'Transform']] as const) {
      cleanup();
      renderRow(field, value, schema[field]);
      expect(screen.getByRole('combobox').textContent).toBe(value);
      expect(screen.queryByRole('textbox')).toBeNull();
    }
  });

  it('keeps a value the schema does not list selectable instead of an out-of-range Select', () => {
    const schema = loadSchemaFromSpec('RibbonRoller');
    renderRow('Axis', 'W', schema.Axis);
    const select = screen.getByRole('combobox');
    expect(select.textContent).toBe('W');
    fireEvent.mouseDown(select);
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['W', 'X', 'Y', 'Z']);
  });

  it('still falls back to the name-keyed list without a descriptor (Direction)', () => {
    renderRow('Direction', 'RotationX', undefined);
    expect(screen.getByRole('combobox').textContent).toBe('RotationX');
  });

  it('plan-2330: a number field with schema options is a choice of numbers labelled with the unit', () => {
    const descriptor = { type: 'number' as const, unit: 'Hz', default: 60, options: [60, 100, 250, 500, 1000] };
    const onEdit = renderRow('fixedTimeStepHz', 250, descriptor);
    const select = screen.getByRole('combobox');
    expect(select.textContent).toBe('250 Hz');
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.mouseDown(select);
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['60 Hz', '100 Hz', '250 Hz', '500 Hz', '1000 Hz']);
    fireEvent.click(screen.getByRole('option', { name: '1000 Hz' }));
    expect(onEdit).toHaveBeenCalledWith(1000);
  });

  it('plan-2330: an absent number with options still gets the choice, a stored value outside the list stays visible', () => {
    const descriptor = { type: 'number' as const, unit: 'Hz', default: 60, options: [60, 100, 250, 500, 1000] };
    renderRow('fixedTimeStepHz', 120, descriptor);
    const select = screen.getByRole('combobox');
    expect(select.textContent).toBe('120 Hz');
    fireEvent.mouseDown(select);
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['120 Hz', '60 Hz', '100 Hz', '250 Hz', '500 Hz', '1000 Hz']);
    cleanup();
    renderRow('fixedTimeStepHz', undefined, descriptor);
    expect(screen.getByRole('combobox')).toBeTruthy();
  });

  it('leaves a plain string field without enum descriptor as a text editor', () => {
    renderRow('Label', 'hello', { type: 'string' });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('textbox')).toBeTruthy();
  });
});
