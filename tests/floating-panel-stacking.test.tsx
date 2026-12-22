// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * FloatingPanel stacking (plan-2291, plan-2044, plan-2578 W8/W10).
 *
 * Since plan-2578 phase 2 the z order and the Escape order of floating windows
 * live in the shared window stack (`window-stack.ts`): visible order = stack
 * order. A window gets `1500 + its place` in the floating band, in open order;
 * a click (pointer-down) or a `focusRequest` brings it to the front; a close
 * renormalises the rest. A declared `zIndex` prop no longer decides (changed on
 * purpose, plan-2578: visible order and stack order are the same).
 */

import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { _resetWindowStack } from '../src/core/hmi/window-stack';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

type Panel = { id: string; focusRequest?: number; zIndex?: number; panelId?: string; withInput?: boolean };

function Host({ panels, tick = 0, onClose }: {
  panels: Panel[]; tick?: number; onClose: (id: string) => void;
}) {
  const [closed, setClosed] = useState<string[]>([]);
  return (
    <ThemeProvider theme={rvDarkTheme}>
      <span data-testid="tick">{tick}</span>
      {panels.map(({ id, withInput, panelId, ...props }) => (
        <FloatingPanel key={id} open={!closed.includes(id)} title={id}
          panelId={panelId ?? `stacking-${id}`} role="dialog" aria-label={id}
          anchorToClick={false} persistGeometry={false}
          defaultWidth={200} minWidth={200} defaultHeight={200}
          {...props}
          onClose={() => {
            onClose(id);
            setClosed(ids => [...ids, id]);
          }}>
          <div>{id} content</div>
          {withInput && <input aria-label={`${id} field`} />}
        </FloatingPanel>
      ))}
    </ThemeProvider>
  );
}

const panel = (id: string) => screen.getByRole('dialog', { name: id });
const z = (id: string) => Number(getComputedStyle(panel(id)).zIndex);
const escape = () => fireEvent.keyDown(document.activeElement ?? document.body, {
  key: 'Escape', code: 'Escape',
});

beforeEach(() => { localStorage.clear(); _resetWindowStack(); });
afterEach(() => { cleanup(); localStorage.clear(); _resetWindowStack(); });

describe('FloatingPanel stacking (plan-2291, plan-2044, plan-2578)', () => {
  it('stacks in open order inside the floating band and keeps it across parent re-renders', () => {
    const onClose = vi.fn();
    const first = [{ id: 'First' }];
    const both = [...first, { id: 'Second' }];
    const { rerender } = render(<Host panels={first} onClose={onClose} />);
    rerender(<Host panels={both} onClose={onClose} />);

    expect(z('First')).toBe(1500);
    expect(z('Second')).toBe(1501);
    for (let tick = 1; tick <= 3; tick++) {
      // Each render creates fresh inline onClose callbacks for both panels.
      rerender(<Host panels={both} tick={tick} onClose={onClose} />);
      expect(z('First')).toBe(1500);
      expect(z('Second')).toBe(1501);
    }

    escape();
    expect(onClose.mock.calls).toEqual([['Second']]);
    expect(screen.queryByRole('dialog', { name: 'Second' })).toBeNull();
    expect(panel('First')).toBeTruthy();
    escape();
    expect(onClose.mock.calls).toEqual([['Second'], ['First']]);
  });

  it('raises only the panel whose focusRequest increases; the others keep their order', () => {
    const onClose = vi.fn();
    const first = [{ id: 'First', focusRequest: 0 }];
    const second = [...first, { id: 'Second' }];
    const all = [...second, { id: 'Third' }];
    const { rerender } = render(<Host panels={first} onClose={onClose} />);
    rerender(<Host panels={second} onClose={onClose} />);
    rerender(<Host panels={all} onClose={onClose} />);
    expect([z('First'), z('Second'), z('Third')]).toEqual([1500, 1501, 1502]);

    const raised = [{ id: 'First', focusRequest: 1 }, ...all.slice(1)];
    rerender(<Host panels={raised} onClose={onClose} />);
    expect(z('First')).toBe(1502);
    expect(z('Second')).toBeLessThan(z('Third'));
    expect(document.activeElement).toBe(panel('First'));
    const raisedZ = z('First');
    rerender(<Host panels={raised} tick={1} onClose={onClose} />);
    expect(z('First')).toBe(raisedZ);

    escape();
    expect(onClose.mock.calls).toEqual([['First']]);
    // Renormalised: the two remaining windows stay at the floor of the band, order kept.
    expect([z('Second'), z('Third')]).toEqual([1500, 1501]);
    escape();
    expect(onClose.mock.calls).toEqual([['First'], ['Third']]);
    escape();
    expect(onClose.mock.calls).toEqual([['First'], ['Third'], ['Second']]);
  });

  it('a declared zIndex no longer decides: the newer window is on top and closes first', () => {
    const onClose = vi.fn();
    const high = [{ id: 'High', zIndex: 1800 }];
    const { rerender } = render(<Host panels={high} onClose={onClose} />);
    rerender(<Host panels={[...high, { id: 'New' }]} onClose={onClose} />);
    expect(z('High')).toBe(1500);
    expect(z('New')).toBe(1501);

    escape();
    expect(onClose.mock.calls).toEqual([['New']]);
    escape();
    expect(onClose.mock.calls).toEqual([['New'], ['High']]);
  });

  it('W10: a pointer-down into a back window raises it without focusRequest, and Escape follows', () => {
    const onClose = vi.fn();
    const { rerender } = render(<Host panels={[{ id: 'A' }]} onClose={onClose} />);
    rerender(<Host panels={[{ id: 'A' }, { id: 'B' }]} onClose={onClose} />);
    expect(z('A')).toBeLessThan(z('B'));

    fireEvent.pointerDown(screen.getByText('A content'));
    expect(z('A')).toBeGreaterThan(z('B'));
    escape();
    expect(onClose.mock.calls).toEqual([['A']]);
  });

  it('W8: Escape typed in a field of a floating window does not close it', () => {
    const onClose = vi.fn();
    render(<Host panels={[{ id: 'Form', withInput: true }]} onClose={onClose} />);
    const field = screen.getByRole('textbox', { name: 'Form field' });
    field.focus();
    fireEvent.keyDown(field, { key: 'Escape', code: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(panel('Form')).toBeTruthy();
    // The same key outside the field closes it.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose.mock.calls).toEqual([['Form']]);
  });

  it('W8: an Escape a local consumer already prevented closes nothing', () => {
    const onClose = vi.fn();
    render(<Host panels={[{ id: 'Solo' }]} onClose={onClose} />);
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    event.preventDefault();
    window.dispatchEvent(event);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('W11: a second simultaneous mount of the same panelId warns in dev', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Host panels={[{ id: 'One', panelId: 'shared-id' }, { id: 'Two', panelId: 'shared-id' }]} onClose={() => {}} />);
    expect(warn.mock.calls.some(([msg]) => String(msg).includes('"shared-id" is mounted twice'))).toBe(true);
    warn.mockRestore();
  });
});
