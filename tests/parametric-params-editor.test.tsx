// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ParametricParamRow, ParametricParamsEditor } from '../src/core/hmi/rv-parametric-params-editor';
import type { ParamDef } from '../src/core/engine/rv-parametric-component';
afterEach(cleanup);
const def: ParamDef = { Name: 'L', Label: 'Overall length', Type: 'number', Unit: 'mm', Min: 10, Max: 107, Step: 5, SliderStep: 20, Default: 20 };
function row(extra: Partial<ParamDef> = {}) {
  const edit = vi.fn();
  render(<ParametricParamRow def={{ ...def, ...extra }} value={20} onEdit={edit} />);
  return { edit, input: screen.getByRole('textbox') as HTMLInputElement, label: screen.getByTestId('rv-scrub-label') };
}
/** Synthetic pointer events do not establish browser pointer capture. */
function scrub(label: HTMLElement, dx: number, shiftKey = false) {
  vi.spyOn(label, 'setPointerCapture').mockImplementation(() => {});
  vi.spyOn(label, 'releasePointerCapture').mockImplementation(() => {});
  fireEvent.pointerDown(label, { pointerId: 1, clientX: 100, button: 0 });
  fireEvent.pointerMove(label, { pointerId: 1, clientX: 100 + dx, shiftKey });
  fireEvent.pointerUp(label, { pointerId: 1, clientX: 100 + dx });
}
describe('parameter controls', () => {
  it('has no slider and keeps the range out of the layout, in the value tooltip', async () => {
    row({ Min: 0, Max: 2300, Step: 100, Default: 2000 });
    expect(screen.queryByRole('slider')).toBeNull();
    expect(screen.queryByText('0 mm')).toBeNull();
    expect(screen.queryByText(/default/)).toBeNull();
    const valueField = screen.getByTestId('rv-number-range');
    fireEvent.mouseOver(valueField);
    await waitFor(() => {
      const tooltipId = valueField.getAttribute('aria-describedby');
      expect(tooltipId ? document.getElementById(tooltipId)?.getAttribute('role') : null).toBe('tooltip');
      expect(tooltipId ? document.getElementById(tooltipId)?.textContent : null).toBe('0 to 2300 mm, default 2000 mm');
    });
  });
  it('puts label and value on one row', () => {
    const { input, label } = row();
    const name = label.getBoundingClientRect();
    const field = input.getBoundingClientRect();
    expect(field.top).toBeLessThan(name.bottom);
    expect(field.bottom).toBeGreaterThan(name.top);
    expect(name.right).toBeLessThanOrEqual(field.left);
  });
  it('dragging the label scrubs the value on the step grid and commits once on release', () => {
    const { edit, label, input } = row();
    scrub(label, 4); // 5 mm per pixel (the step): 20 + 4 * 5
    expect(input.value).toBe('40');
    expect(edit).toHaveBeenCalledExactlyOnceWith(40);
  });
  it('a label drag stops at the bounds, Shift scrubs ten times finer, a plain click commits nothing', () => {
    const { edit, label, input } = row();
    scrub(label, 500);
    expect(edit).toHaveBeenLastCalledWith(105); // highest grid point below Max 107
    scrub(label, -20, true); // 105 - 20 * 0.5
    expect(input.value).toBe('95');
    edit.mockClear();
    scrub(label, 0);
    expect(edit).not.toHaveBeenCalled();
  });
  it('a disabled row and a non-numeric row do not scrub', () => {
    const edit = vi.fn();
    render(<ParametricParamRow def={def} value={20} disabled onEdit={edit} />);
    scrub(screen.getByTestId('rv-scrub-label'), 10);
    expect(edit).not.toHaveBeenCalled();
    cleanup();
    render(<ParametricParamRow def={{ ...def, Type: 'bool', Default: false }} value={false} onEdit={edit} />);
    expect(screen.queryByTestId('rv-scrub-label')).toBeNull();
  });
  it('keeps every value in the same right-hand column, bounded or not', () => {
    render(<ParametricParamsEditor defs={[def, { ...def, Name: 'Free', Label: 'Free', Min: undefined, Max: undefined }]}
      values={{ L: 20, Free: 20 }} onEdit={vi.fn()} />);
    const [bounded, free] = screen.getAllByRole('textbox').map(e => e.getBoundingClientRect());
    expect(Math.abs(bounded.right - free.right)).toBeLessThan(1);
    expect(Math.abs(bounded.width - free.width)).toBeLessThan(1);
  });
  it('omits the heading of a lone default group and shows named groups', () => {
    const { unmount } = render(<ParametricParamsEditor defs={[def]} values={{ L: 20 }} onEdit={vi.fn()} />);
    expect(screen.queryByText('General')).toBeNull();
    unmount();
    render(<ParametricParamsEditor defs={[def, { ...def, Name: 'W', Group: 'Frame' }]} values={{ L: 20, W: 20 }} onEdit={vi.fn()} />);
    expect(screen.getByText('General')).toBeTruthy();
    expect(screen.getByText('Frame')).toBeTruthy();
  });

  it('the compact tooltip wrapper uses the same rows including advanced parameters', () => {
    render(<ParametricParamsEditor compact defs={[def, { ...def, Name: 'Extra', Label: 'Extra dimension', Advanced: true }]}
      values={{ L: 20, Extra: 25 }} onEdit={vi.fn()} />);
    expect(screen.getAllByRole('textbox')).toHaveLength(2);
    expect(screen.queryByText('Advanced')).toBeNull();
  });
  it('announces label, unit and range on the value field', () => {
    const { input } = row();
    expect(input.getAttribute('aria-label')).toContain('Overall length (mm), range 10 to 107');
  });
  it('rejects range violations without commit and shows the snap before commit', () => {
    const { edit, input } = row();
    fireEvent.change(input, { target: { value: '200' } }); fireEvent.blur(input);
    expect(screen.getByRole('alert').textContent).toContain('max. 107 mm');
    expect(input.getAttribute('aria-invalid')).toBe('true'); expect(edit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '43' } });
    expect(screen.getByText(/\u2192 45/)).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.blur(input);
    expect(edit).toHaveBeenCalledExactlyOnceWith(45);
  });
  it('steps with ArrowUp/Down and coarsely with Shift or Page keys; Left/Right stay with the caret', () => {
    const { edit, input } = row();
    fireEvent.keyDown(input, { key: 'ArrowUp' }); expect(edit).toHaveBeenLastCalledWith(25);
    fireEvent.keyDown(input, { key: 'ArrowUp', shiftKey: true }); expect(edit).toHaveBeenLastCalledWith(45);
    fireEvent.keyDown(input, { key: 'PageUp' }); expect(edit).toHaveBeenLastCalledWith(65);
    fireEvent.keyDown(input, { key: 'PageDown' }); expect(edit).toHaveBeenLastCalledWith(45);
    fireEvent.keyDown(input, { key: 'ArrowDown' }); expect(edit).toHaveBeenLastCalledWith(40);
    edit.mockClear();
    for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) fireEvent.keyDown(input, { key });
    expect(edit).not.toHaveBeenCalled();
  });
  it('keeps continuous typed values and integer increments', () => {
    const { input, edit } = row({ Step: undefined });
    fireEvent.change(input, { target: { value: '20.125' } }); fireEvent.blur(input);
    expect(edit).toHaveBeenLastCalledWith(20.125);
  });
  it('uses at least one for integers and resets a changed row', () => {
    const edit = vi.fn();
    render(<ParametricParamRow def={{ ...def, Type: 'int', Step: 0.1 }} value={21} onEdit={edit} />);
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'ArrowUp' });
    expect(edit).toHaveBeenLastCalledWith(22);
    fireEvent.click(screen.getByRole('button', { name: 'Reset Overall length' }));
    expect(edit).toHaveBeenLastCalledWith(20);
  });
  it('shows groups, advanced and pending while keeping busy inputs active', () => {
    render(<ParametricParamsEditor defs={[{ ...def, Group: 'Dimensions' }, { ...def, Name: 'Other', Advanced: true }]}
      values={{ L: 20 }} onEdit={vi.fn()} state={{ draft: { L: 25 }, sceneValues: { L: 20 }, pending: true, busy: true, error: null }} />);
    expect(screen.getByText('Dimensions')).toBeTruthy();
    expect(screen.getByRole('textbox').hasAttribute('disabled')).toBe(false);
    expect(screen.getByText(/Requested: 25; scene: 20/)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
