// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FieldRow } from '../src/core/hmi/rv-field-row';

afterEach(cleanup);
function setup(refusal: string | null) {
  const onEdit = vi.fn();
  render(<FieldRow fieldName="Name" value="Old" status="consumed" isOverridden={false}
    nodePath="Root/Part" componentType="Example" viewer={null} signalStore={null}
    onEdit={onEdit} onReset={() => {}} ruleCheck={{ pending: null,
      refusal: () => refusal, warnings: () => ['Recommended name differs.'] }} />);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: 'New' } });
  fireEvent.blur(input);
  return { input, onEdit };
}
it('shows warning feedback as a described status without blocking commit', () => {
  const { input, onEdit } = setup(null);
  const message = screen.getByRole('status');
  expect(message.textContent).toContain('Recommended name differs.');
  expect(message.id).not.toBe('');
  expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(message.id);
  expect(onEdit).toHaveBeenCalledWith('New');
});
it('keeps a refusal as the existing row alert and blocks the commit', () => {
  const { onEdit } = setup('This name is reserved.');
  expect(screen.getByRole('alert').textContent).toBe('This name is reserved.');
  expect(screen.getByRole('status').textContent).toContain('Recommended name differs.');
  expect(onEdit).not.toHaveBeenCalled();
});
