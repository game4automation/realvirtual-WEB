// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.8 — `ActionDropdownSegment` opens on a click only
 * (ui-surfaces W6 "nothing opens on hover", W7 "a toggle shows its state").
 *
 * Hover shows the trigger's tooltip and nothing else; leaving trigger or paper
 * closes nothing; the trigger carries `aria-expanded`; Escape and a click
 * outside close. Fake timers prove that no dwell timer opens the menu later.
 *
 * `React` synthesizes `pointerenter`/`pointerleave` from the delegated
 * `pointerover`/`pointerout` pair, so the tests dispatch THOSE.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ActionDropdownSegment, ActionGroupPill, type ActionDropdownItem } from '../src/core/hmi/action-group';

const trigger = () => screen.getByTestId('dd-trigger');
const paper = () => document.querySelector<HTMLElement>('[data-rv-dropdown-paper]');

const items: ActionDropdownItem[] = [
  { key: 'a', label: 'Alpha', active: true, onClick: () => {}, testId: 'dd-a' },
  { key: 'b', label: 'Beta', onClick: () => {}, testId: 'dd-b' },
];

function renderSegment() {
  return render(
    <div>
      <input data-testid="outside-input" />
      <button type="button" data-testid="outside-button">outside</button>
      <div style={{ position: 'fixed', bottom: 8, right: 8, zIndex: 1200 }}>
        <ActionGroupPill>
          <ActionDropdownSegment
            title="More view options"
            menuLabel="More view options"
            icon={<span>i</span>}
            items={items}
            buttonProps={{ 'data-testid': 'dd-trigger' }}
          />
        </ActionGroupPill>
      </div>
    </div>,
  );
}

const hoverIn = (el: HTMLElement) => fireEvent.pointerOver(el, { pointerType: 'mouse' });
const hoverOut = (el: HTMLElement) => fireEvent.pointerOut(el, { pointerType: 'mouse' });

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('ActionDropdownSegment — click only (plan-2578 W6/W7)', () => {
  it('a mouse resting on the trigger opens nothing, however long', () => {
    vi.useFakeTimers();
    renderSegment();
    const input = screen.getByTestId('outside-input');
    act(() => { input.focus(); });
    act(() => { hoverIn(trigger()); });
    act(() => { vi.advanceTimersByTime(5000); });
    expect(paper()).toBeNull();
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
    // Hover never touches the keyboard focus either.
    expect(input).toHaveFocus();
  });

  it('a click opens, sets aria-expanded and puts the focus on the active row', async () => {
    renderSegment();
    expect(trigger()).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(trigger());
    await waitFor(() => expect(paper()).not.toBeNull());
    expect(trigger()).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(screen.getByTestId('dd-a')).toHaveFocus());
  });

  it('leaving trigger and paper closes nothing', () => {
    vi.useFakeTimers();
    renderSegment();
    act(() => { fireEvent.click(trigger()); });
    expect(paper()).not.toBeNull();
    act(() => { hoverIn(trigger()); });
    act(() => { hoverOut(trigger()); });
    act(() => { hoverIn(paper()!); });
    act(() => { hoverOut(paper()!); });
    act(() => { vi.advanceTimersByTime(5000); });
    expect(paper()).not.toBeNull();
    expect(trigger()).toHaveAttribute('aria-expanded', 'true');
  });

  it('a second click on the trigger closes it', () => {
    renderSegment();
    act(() => { fireEvent.click(trigger()); });
    expect(paper()).not.toBeNull();
    act(() => { fireEvent.click(trigger()); });
    expect(paper()).toBeNull();
    expect(trigger()).toHaveAttribute('aria-expanded', 'false');
  });

  it('Escape closes and hands the focus back to the trigger', async () => {
    renderSegment();
    fireEvent.click(trigger());
    await waitFor(() => expect(screen.getByTestId('dd-a')).toHaveFocus());
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(paper()).toBeNull();
    expect(trigger()).toHaveFocus();
  });

  it('a click outside closes', async () => {
    renderSegment();
    fireEvent.click(trigger());
    await waitFor(() => expect(paper()).not.toBeNull());
    // ClickAwayListener arms itself one macrotask after mounting.
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    fireEvent.click(screen.getByTestId('outside-button'));
    await waitFor(() => expect(paper()).toBeNull());
  });
});
