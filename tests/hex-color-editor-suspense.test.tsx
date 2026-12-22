// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Keep exactly one case per file: the pending row is only observable on the FIRST
// load of the lazy chunk in a module graph. Browser mode does not re-evaluate
// modules between cases in one file.

import * as React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { HexColorEditor } from '../src/core/hmi/rv-field-editors';

afterEach(() => {
  cleanup();
});

// Inspector editors 5, 8, 12–14; UI surfaces 10: keep the value and accessible
// state visible while loading, then commit a local draft through the callback.
function expectPendingRow() {
  const pending = screen.getByTestId('hex-color-pending');
  expect(pending.textContent).toContain('#AABBCC');
  expect(pending.getAttribute('aria-busy')).toBe('true');
  expect(pending.getAttribute('aria-label')).toBe('Color');
  const textbox = screen.queryByRole('textbox') as HTMLInputElement | null;
  if (textbox) expect(textbox.disabled || textbox.readOnly).toBe(true);
  const swatch = pending.querySelector<HTMLInputElement>('input[type="color"]');
  if (swatch) expect(swatch.disabled).toBe(true);
  return pending;
}

describe('HexColorEditor owns its Suspense boundary', () => {
  it('shows a non-editable pending value, then loads and commits on Enter', async () => {
    const onChange = vi.fn();
    render(<HexColorEditor value="#aabbcc" onChange={onChange} ariaLabel="Color" />);

    expectPendingRow();
    expect(onChange).not.toHaveBeenCalled();

    const textbox = await screen.findByRole('textbox') as HTMLInputElement;
    expect(textbox.value).toBe('#AABBCC');
    expect(textbox.disabled).toBe(false);
    expect(textbox.readOnly).toBe(false);
    const swatch = screen.getByLabelText('Color') as HTMLInputElement;
    expect(swatch.tagName).toBe('INPUT');
    expect(swatch.type).toBe('color');
    expect(swatch.disabled).toBe(false);
    expect(screen.queryByTestId('hex-color-pending')).toBeNull();

    fireEvent.change(textbox, { target: { value: '#abcdef' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.keyDown(textbox, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledExactlyOnceWith('#ABCDEF');
  });
});
