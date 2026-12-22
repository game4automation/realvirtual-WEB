// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2701 §9 (SOL 2, inspector-editors 13, ui-surfaces W7) — keyboard and focus of
 * AddActionButton: a menu opener announces `aria-haspopup="menu"` and its
 * `aria-expanded` state, Escape closes the menu and MUI returns focus to the button;
 * the forwarded ref reaches the real `<button>`; RvStringListField keeps its focus
 * return onto the add button after the last entry is removed.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { createRef, useState } from 'react';
import { Menu, MenuItem } from '@mui/material';
import { AddActionButton } from '../src/core/hmi/rv-add-action-button';
import { RvStringListField } from '../src/core/hmi/json-editor/RvStringListField';

afterEach(cleanup);

function MenuOpener() {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return <>
    <AddActionButton label="Add bridge…" menuOpen={!!anchor} onClick={e => setAnchor(e.currentTarget)} />
    <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
      <MenuItem onClick={() => setAnchor(null)}>Mirror…</MenuItem>
      <MenuItem onClick={() => setAnchor(null)}>Mapping…</MenuItem>
    </Menu>
  </>;
}

describe('AddActionButton keyboard and focus (plan-2701)', () => {
  it('menu opener: aria-haspopup, aria-expanded follows the menu, Escape closes and returns focus', async () => {
    render(<MenuOpener />);
    const button = screen.getByRole('button', { name: 'Add bridge…' });
    expect(button.getAttribute('aria-haspopup')).toBe('menu');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await userEvent.tab();
    expect(document.activeElement).toBe(button);
    await userEvent.keyboard('{Enter}');
    expect(await screen.findByRole('menu')).toBeTruthy();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(button.getAttribute('aria-expanded')).toBe('false');
    await waitFor(() => expect(document.activeElement).toBe(button));
  });

  it('a plain opener has no popup attributes', () => {
    render(<AddActionButton label="Add topic" onClick={() => {}} />);
    const button = screen.getByRole('button', { name: 'Add topic' });
    expect(button.hasAttribute('aria-haspopup')).toBe(false);
    expect(button.hasAttribute('aria-expanded')).toBe(false);
  });

  it('the ref reaches the real button', () => {
    const ref = createRef<HTMLButtonElement>();
    render(<AddActionButton ref={ref} label="Add path" onClick={() => {}} />);
    expect(ref.current).toBe(screen.getByRole('button', { name: 'Add path' }));
    expect(ref.current?.tagName).toBe('BUTTON');
  });

  it('RvStringListField: after removing the last entry the add button has the focus', async () => {
    let stored: unknown = ['A/B'];
    const origin = {
      documentKey: {}, fieldKey: 'Paths',
      commit(value: unknown) { stored = value; return undefined; },
    };
    render(<RvStringListField origin={origin} value={stored} label="Paths" maxItems={8}
      suggestions={[]} validate={() => undefined} />);
    screen.getByRole('button', { name: 'Remove path 1' }).click();
    const add = screen.getByRole('button', { name: 'Add path' });
    await waitFor(() => expect(document.activeElement).toBe(add));
    expect(add.hasAttribute('data-rv-add-action')).toBe(true);
  });
});
