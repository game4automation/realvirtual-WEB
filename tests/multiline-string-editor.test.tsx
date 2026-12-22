// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MultilineStringEditor } from '../src/core/hmi/rv-field-editors';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function textarea() {
  const input = screen.getByRole('textbox', { name: 'Notes' });
  expect(input).toBeInstanceOf(HTMLTextAreaElement);
  return input as HTMLTextAreaElement;
}

describe('MultilineStringEditor', () => {
  it('leaves Enter to the textarea and commits the whole draft on blur', () => {
    const onChange = vi.fn();
    render(<MultilineStringEditor ariaLabel="Notes" value="first" onChange={onChange} />);
    const input = textarea();
    fireEvent.change(input, { target: { value: 'first line' } });
    expect(fireEvent.keyDown(input, { key: 'Enter' })).toBe(true);
    // Synthetic key events do not perform the browser's default insertion.
    fireEvent.input(input, { target: { value: 'first line\nsecond' } });
    expect(input.value).toBe('first line\nsecond');
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(input.value);
  });

  it.each(['ctrlKey', 'metaKey'])('commits with %s + Enter without inserting another newline', modifier => {
    const onChange = vi.fn();
    render(<MultilineStringEditor ariaLabel="Notes" value="" onChange={onChange} />);
    const input = textarea();
    fireEvent.change(input, { target: { value: 'one\ntwo' } });
    expect(fireEvent.keyDown(input, { key: 'Enter', [modifier]: true })).toBe(false);
    expect(onChange).toHaveBeenCalledExactlyOnceWith('one\ntwo');
  });

  it('consumes Escape only while reverting a dirty draft', () => {
    const onChange = vi.fn(), parent = vi.fn();
    render(<div onKeyDown={parent}><MultilineStringEditor ariaLabel="Notes" value="stored" onChange={onChange} /></div>);
    const input = textarea();
    fireEvent.change(input, { target: { value: 'draft' } });
    expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(false);
    expect(input.value).toBe('stored');
    expect(parent).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(true);
    expect(parent).toHaveBeenCalledTimes(1);
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('resyncs outside changes and never writes an unchanged value', () => {
    const onChange = vi.fn();
    const editor = (value: string) => <MultilineStringEditor ariaLabel="Notes" value={value} onChange={onChange} />;
    const view = render(editor('initial'));
    const input = textarea();
    view.rerender(editor('external'));
    expect(input.value).toBe('external');
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('exposes constraints, refuses invalid drafts and respects a read-only change', () => {
    const onChange = vi.fn();
    const editor = (disabled = false) => <MultilineStringEditor ariaLabel="Notes" value="" onChange={onChange}
      describedBy="hint" maxLength={24} placeholder="Enter notes" disabled={disabled}
      validate={text => text === 'invalid' ? 'Reserved text' : null} />;
    const view = render(editor());
    const input = textarea();
    expect(input.maxLength).toBe(24);
    expect(input.placeholder).toBe('Enter notes');
    expect(input.getAttribute('aria-describedby')).toBe('hint');
    fireEvent.change(input, { target: { value: 'invalid' } });
    expect(screen.getByRole('alert').textContent).toBe('Reserved text');
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    fireEvent.blur(input);
    fireEvent.change(input, { target: { value: 'valid' } });
    view.rerender(editor(true));
    expect(input.disabled).toBe(true);
    fireEvent.blur(input);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('grows from two rows to fit a long comment without an internal scrollbar', () => {
    // MUI measures a hidden textarea. Supply line heights in environments without layout.
    const simulated = navigator.userAgent.includes('jsdom');
    if (simulated) {
      vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: Element) {
        return (this as HTMLTextAreaElement).value.split('\\n').length * 16;
      });
    }
    const editor = (value: string) => <MultilineStringEditor ariaLabel="Notes" value={value} onChange={vi.fn()} />;
    const view = render(editor('short'));
    const input = textarea();
    expect(input.rows).toBe(2);
    const height = () => simulated ? parseFloat(input.style.height) : input.clientHeight;
    const initialHeight = height();
    view.rerender(editor(Array(40).fill('Another line').join('\n')));
    expect(height()).toBeGreaterThan(initialHeight);
    expect(input.scrollHeight).toBeLessThanOrEqual(height() + 1);
  });
});
