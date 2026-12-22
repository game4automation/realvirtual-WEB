// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ParametricParamRow } from '../src/core/hmi/rv-parametric-params-editor';
import type { ParamDef } from '../src/core/engine/rv-parametric-component';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const def: ParamDef = { Name: 'Length', Label: 'Length', Type: 'number', Min: 0, Max: 100, Step: 1, Default: 20 };
function fixture() {
  const edit = vi.fn(); const draft = vi.fn(); const cancel = vi.fn();
  const view = render(<ParametricParamRow def={def} value={20} onEdit={edit} onDraft={draft} onCancel={cancel} />);
  const input = screen.getByRole('textbox');
  const label = screen.getByTestId('rv-scrub-label');
  // Synthetic pointer events do not establish browser pointer capture.
  vi.spyOn(label, 'setPointerCapture').mockImplementation(() => {});
  vi.spyOn(label, 'releasePointerCapture').mockImplementation(() => {});
  // One unit per pixel (range 100 over 300 px is slower than the step): x = value.
  const begin = () => { fireEvent.pointerDown(label, { pointerId: 1, clientX: 20, button: 0 }); };
  const move = (clientX: number) => { fireEvent.pointerMove(label, { pointerId: 1, clientX }); };
  const up = (clientX: number) => { fireEvent.pointerUp(label, { pointerId: 1, clientX }); };
  return { ...view, edit, draft, cancel, input, label, begin, move, up };
}

describe('parameter preview gestures', () => {
  it('previews while dragging, then commits once on release even after a draft prop update', () => {
    const f = fixture(); f.begin();
    f.move(60);
    expect(f.draft).toHaveBeenLastCalledWith(60); expect(f.edit).not.toHaveBeenCalled();
    f.rerender(<ParametricParamRow def={def} value={60} onEdit={f.edit} onDraft={f.draft} onCancel={f.cancel} />);
    f.move(75);
    f.up(75);
    expect(f.edit).toHaveBeenCalledExactlyOnceWith(75);
  });

  it('Escape discards the label-scrub draft and suppresses the following pointer release', () => {
    const f = fixture(); f.begin();
    f.move(60);
    fireEvent.keyDown(document, { key: 'Escape' });
    f.move(80);
    f.up(80);
    expect(f.cancel).toHaveBeenCalledOnce(); expect(f.edit).not.toHaveBeenCalled();
    expect((f.input as HTMLInputElement).value).toBe('20');
  });

  it('Enter followed by blur commits one typed change', () => {
    const f = fixture();
    fireEvent.change(f.input, { target: { value: '42' } });
    fireEvent.keyDown(f.input, { key: 'Enter' }); fireEvent.blur(f.input);
    expect(f.edit).toHaveBeenCalledExactlyOnceWith(42);
  });

  it('the standard scrub handle previews and supports Escape without committing', () => {
    const f = fixture();
    const handle = screen.getByLabelText(/drag handle/);
    // Synthetic pointer events do not establish browser pointer capture.
    vi.spyOn(handle, 'setPointerCapture').mockImplementation(() => {});
    vi.spyOn(handle, 'releasePointerCapture').mockImplementation(() => {});
    fireEvent.pointerDown(handle, { pointerId: 2, clientX: 0 });
    fireEvent.pointerMove(handle, { pointerId: 2, clientX: 10 });
    expect(f.draft).toHaveBeenLastCalledWith(30);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.pointerUp(handle, { pointerId: 2, clientX: 10 });
    expect(f.cancel).toHaveBeenCalledOnce(); expect(f.edit).not.toHaveBeenCalled();
  });
});
