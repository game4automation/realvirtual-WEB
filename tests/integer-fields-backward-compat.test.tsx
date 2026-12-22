// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { NumberEditor } from '../src/core/hmi/rv-field-editors';

afterEach(cleanup);

// Exercise the standard editor with each real descriptor, without component-specific UI.
describe('integer fields preserve authored fractional values', () => {
  it.each([
    ['SignalConnector', 'CompareValue', 0],
    ['SignalConnector', 'TrueValue', 1],
    ['SignalConnector', 'FalseValue', 0],
    ['SignalConnector', 'Bit', 0],
    ['ContactProfile', 'Priority', 0],
    ['LocomotionPolicy', 'Decimation', 4],
  ] as const)('%s.%s retains its default and stored value', (type, field, previousDefault) => {
    const descriptor = loadSchemaFromSpec(type)[field];
    expect(descriptor.default).toBe(previousDefault);
    expect(descriptor.integer).toBe(true);
    const stored = JSON.parse(JSON.stringify({ [field]: 2.5 })) as Record<string, number>;
    const onChange = vi.fn();
    render(createElement(NumberEditor, {
      value: stored[field], onChange, integer: descriptor.integer,
      min: descriptor.min, max: descriptor.max, step: descriptor.step,
    }));
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('2.5');
    fireEvent.focus(input);
    fireEvent.blur(input);
    expect(input.value).toBe('2.5');
    expect(stored[field]).toBe(2.5);
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '3.5' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('whole number');
    expect(stored[field]).toBe(2.5);
  });
});
