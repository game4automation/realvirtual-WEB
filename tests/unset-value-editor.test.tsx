// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { NumberEditor } from '../src/core/hmi/rv-field-editors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { registerUiMeta } from '../src/core/engine/rv-ui-meta';
import { ruleCheckFor } from '../src/core/hmi/rv-inspector-rules';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { descriptorRejection, fieldRejection } from '../src/core/hmi/component-commands';
import { parseWebStartLayout } from '../src/core/engine/rv-web-start-layout';

afterEach(cleanup);

describe('unset standard editors', () => {
  it.each([0, -1, '', 7])('shows sentinel %s without writing on focus or blur and preserves override reset', sentinel => {
    registerUiMeta('UnsetEditorTest', { fields: { Value: { unsetValue: sentinel } } });
    const onEdit = vi.fn(), onReset = vi.fn();
    const props = {
      fieldName: 'Value', value: sentinel, status: 'consumed' as const,
      descriptor: { type: typeof sentinel === 'number' ? 'number' as const : 'string' as const },
      isOverridden: false, onEdit, onReset, viewer: null, signalStore: null,
      ruleCheck: ruleCheckFor('UnsetEditorTest', 'Value', {}, null),
    };
    const view = render(<FieldRow {...props} />);
    const input = screen.getByPlaceholderText(sentinel === '' || sentinel === -1 ? 'none' : 'off');
    expect((input as HTMLInputElement).value).toBe('');
    input.focus();
    input.blur();
    expect(onEdit).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('reset Value to default')).toBeNull();
    view.rerender(<FieldRow {...props} value={sentinel === '' ? 'base' : 20} isOverridden />);
    fireEvent.click(screen.getByLabelText('reset Value to default'));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it.each([['SpeedFactor', 0.01], ['CameraFov', 10], ['CameraOrthoHeight', 1]] as const)(
    '%s retains its range, accepts zero and refuses the gap with shared text', (field, minimum) => {
      const descriptor = loadSchemaFromSpec('WebStartLayout')[field];
      expect(descriptor.min).toBe(minimum);
      expect(descriptor.unsetValue).toBe(0);
      const validate = (value: unknown) => fieldRejection('WebStartLayout', field, value, {});
      expect(validate(0)).toBeNull();
      expect(validate(minimum)).toBeNull();
      expect(validate(minimum / 2)).toBe(`Minimum is ${minimum}`);
      const onEdit = vi.fn();
      render(<FieldRow fieldName={field} value={0} status="consumed" isOverridden={false}
        descriptor={descriptor} validate={validate} onEdit={onEdit} onReset={() => {}}
        viewer={null} signalStore={null}
        ruleCheck={{ unsetValue: 0, pending: null, refusal: () => null, warnings: () => [] }} />);
      const input = screen.getByPlaceholderText('off');
      fireEvent.change(input, { target: { value: String(minimum / 2) } });
      fireEvent.keyDown(input, { key: 'Enter' });
      fireEvent.blur(input);
      expect(onEdit).not.toHaveBeenCalled();
      expect(screen.getAllByRole('alert')[0].textContent).toBe(`Minimum is ${minimum}`);
      const raw = { [field]: minimum / 2 };
      expect(parseWebStartLayout(raw).config[field]).toBe(minimum / 2);
      expect(raw[field]).toBe(minimum / 2);
    });
});


describe('sentinel independent constraints', () => {
  it.each([
    [{ type: 'number' as const, integer: true, unsetValue: 0.5 }, 0.5, 'Expected an integer'],
    [{ type: 'number' as const, options: [1, 2] as number[], unsetValue: 0 }, 0, 'Allowed values: 1, 2'],
    [{ type: 'number' as const, exclusiveMin: 0, unsetValue: 0 }, 0, 'Must be greater than 0'],
  ] as const)('enforces %j', (descriptor, value, reason) => {
    expect(descriptorRejection(descriptor, value)).toBe(reason);
  });
});


describe('unset numeric gestures', () => {
  it.each([
    [0, -360, 360, 1], [0, undefined, undefined, 1],
    [-1, undefined, undefined, 0], [0, 10, 120, 10],
  ])('drags from %s with bounds %s / %s', (sentinel, min, max, expected) => {
    const onChange = vi.fn();
    render(<NumberEditor value={sentinel!} unsetValue={sentinel} min={min} max={max}
      onChange={onChange} ariaLabel="Sentinel" />);
    const handle = screen.getByLabelText('Sentinel drag handle');
    // Synthetic pointer events do not establish a browser pointer capture.
    handle.setPointerCapture = vi.fn();
    handle.releasePointerCapture = vi.fn();
    fireEvent.pointerDown(handle, { pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 101 });
    expect(onChange).toHaveBeenCalledWith(expected);
    fireEvent.pointerUp(handle, { pointerId: 1, clientX: 101 });
  });
  it('clamps above an annotated range whose sentinel is inside it', () => {
    const onChange = vi.fn();
    render(<NumberEditor value={10} unsetValue={0} min={0} max={4096}
      validate={n => n > 4096 ? 'Maximum is 4096' : null} onChange={onChange} />);
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: '5000' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledExactlyOnceWith(4096);
    expect((input as HTMLInputElement).value).toBe('4096');
  });
});

describe('unset row states', () => {
  it('renders no Set to off or Set to none button for rows with unsetValue', () => {
    const onEdit = vi.fn();
    const props = { fieldName: 'Value', status: 'consumed' as const,
      isOverridden: false, onEdit, onReset: () => {}, viewer: null, signalStore: null };
    for (const sentinel of [0, -1, ''] as const) {
      registerUiMeta('UnsetActionAbsenceTest', { fields: { Value: { unsetValue: sentinel } } });
      for (const value of [sentinel, sentinel === '' ? 'base' : 20]) {
        const ruleCheck = ruleCheckFor('UnsetActionAbsenceTest', 'Value', { Value: value }, null);
        expect(ruleCheck.unsetValue).toBe(sentinel);
        const view = render(<FieldRow {...props} value={value}
          descriptor={{ type: typeof sentinel === 'number' ? 'number' : 'string' }}
          ruleCheck={ruleCheck} />);
        expect(screen.queryByRole('button', { name: 'Set to off' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Set to none' })).toBeNull();
        view.unmount();
      }
    }
    expect(onEdit).not.toHaveBeenCalled();
  });
  it('does not block before metadata arrives, then displays the sentinel', () => {
    const onEdit = vi.fn();
    const props = { fieldName: 'Value', value: 0, status: 'consumed' as const,
      isOverridden: false, descriptor: { type: 'number' as const }, onEdit,
      onReset: () => {}, viewer: null, signalStore: null };
    const view = render(<FieldRow {...props} ruleCheck={ruleCheckFor('UnsetPendingTest', 'Value', {}, null)} />);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('0');
    expect(input.getAttribute('placeholder')).toBeFalsy();
    fireEvent.change(input, { target: { value: '2' } });
    expect(onEdit).toHaveBeenCalledWith(2);
    registerUiMeta('UnsetPendingTest', { fields: { Value: { unsetValue: 0 } } });
    view.rerender(<FieldRow {...props} value={2} ruleCheck={ruleCheckFor('UnsetPendingTest', 'Value', {}, null)} />);
    view.rerender(<FieldRow {...props} ruleCheck={ruleCheckFor('UnsetPendingTest', 'Value', {}, null)} />);
    expect(input.value).toBe('');
    expect(input.placeholder).toBe('off');
  });
});


describe('controlled numeric sentinel acknowledgement', () => {
  it.each([['20', 20], ['5000', 4096]] as const)(
    'preserves typed %s after Enter when the parent does not acknowledge', (typed, expected) => {
      const onChange = vi.fn();
      render(<NumberEditor value={0} unsetValue={0} min={0} max={4096}
        onChange={onChange} ariaLabel="Unacknowledged value" />);
      const input = screen.getByLabelText('Unacknowledged value') as HTMLInputElement;
      expect(input.value).toBe('');
      expect(input.placeholder).toBe('off');
      fireEvent.change(input, { target: { value: typed } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(onChange).toHaveBeenLastCalledWith(expected);
      expect(input.value).toBe(String(expected));
      expect(input.getAttribute('placeholder')).toBeFalsy();
    });

  it.each([[20, '0', ''], [0, '20', '20']] as const)(
    'settles %s to typed %s without a second blur commit', async (initial, typed, displayed) => {
      const onChange = vi.fn();
      function Parent() {
        const [value, setValue] = useState<number>(initial);
        return <NumberEditor value={value} unsetValue={0} ariaLabel="Acknowledged value"
          onChange={next => { onChange(next); setValue(next); }} />;
      }
      render(<Parent />);
      const input = screen.getByLabelText('Acknowledged value') as HTMLInputElement;
      input.focus();
      fireEvent.change(input, { target: { value: typed } });
      await expect.poll(() => input.value).toBe(displayed);
      if (typed === '0') expect(input.placeholder).toBe('off');
      expect(onChange).toHaveBeenCalledExactlyOnceWith(Number(typed));
      input.blur();
      await expect.poll(() => input.value).toBe(displayed);
      if (typed === '0') expect(input.placeholder).toBe('off');
      expect(onChange).toHaveBeenCalledExactlyOnceWith(Number(typed));
    });
  it.each([[0, 'off'], [-1, 'none']])('draws no unit after the state word while sentinel %s is shown', (sentinel, word) => {
    const { container, rerender } = render(<NumberEditor value={sentinel} unsetValue={sentinel} unit="s" ariaLabel="Interval" onChange={vi.fn()} />);
    expect((screen.getByRole('textbox') as HTMLInputElement).placeholder).toBe(word);
    expect(container.textContent).not.toContain('s');
    // A real value keeps its unit.
    rerender(<NumberEditor value={5} unsetValue={sentinel} unit="s" ariaLabel="Interval" onChange={vi.fn()} />);
    expect(container.textContent).toContain('s');
  });
});


it('nullable schema number keeps null as Automatic, labels mm, and commits null only on the explicit unset action', () => {
  const descriptor = loadSchemaFromSpec('MotionTarget').Rail, onEdit = vi.fn();
  expect(descriptor.type).toBe('number'); expect(descriptor.nullable).toBe(true); expect(descriptor.unsetValue).toBeNull();
  const props = { fieldName: 'Rail', status: 'consumed' as const, isOverridden: false,
    descriptor, onEdit, onReset: () => {}, viewer: null, signalStore: null, unit: 'mm' };
  const view = render(<FieldRow {...props} value={null} />);
  const input = screen.getByPlaceholderText('Automatic'); input.focus(); input.blur(); expect(onEdit).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull(); expect(screen.getByText('mm')).toBeTruthy();
  view.rerender(<FieldRow {...props} value={25} />);
  fireEvent.click(screen.getByLabelText('Set Rail to Automatic')); expect(onEdit).toHaveBeenLastCalledWith(null);
});
