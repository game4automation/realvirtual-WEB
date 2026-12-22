// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import {
  SignalSearchOverlay,
  type SignalSearchItem,
} from '../src/core/hmi/SignalSearchOverlay';

const theme = createTheme();
const originalResizeObserver = window.ResizeObserver;
const signals: SignalSearchItem[] = [
  { name: 'Start', direction: 'output', plcType: 'PLCOutputBool' },
  { name: 'Stop', direction: 'output', plcType: 'PLCOutputBool' },
  { name: 'Speed', direction: 'input', plcType: 'PLCInputFloat' },
];

class ControlledResizeObserver implements ResizeObserver {
  static instances: ControlledResizeObserver[] = [];
  readonly targets = new Set<Element>();

  static flush(): void {
    for (const observer of this.instances) {
      for (const target of observer.targets) {
        const rect = target.isConnected
          ? target.getBoundingClientRect()
          : new DOMRectReadOnly(0, 0, 0, 0);
        observer.deliver(target, rect.width, rect.height);
      }
    }
  }

  constructor(private readonly callback: ResizeObserverCallback) {
    ControlledResizeObserver.instances.push(this);
  }

  observe(target: Element, _options?: ResizeObserverOptions): void {
    this.targets.add(target);
  }

  unobserve(target: Element): void {
    this.targets.delete(target);
  }

  disconnect(): void {
    this.targets.clear();
  }

  deliverZero(target: Element): void {
    this.deliver(target, 0, 0);
  }

  private deliver(target: Element, width: number, height: number): void {
    // A fix that stops observing while closed must not receive a stale callback.
    if (!this.targets.has(target)) return;
    const box: ResizeObserverSize = { inlineSize: width, blockSize: height };
    this.callback([{
      target,
      contentRect: new DOMRectReadOnly(0, 0, width, height),
      // virtual-core reads borderBoxSize[0], not contentRect.
      borderBoxSize: [box],
      contentBoxSize: [box],
      devicePixelContentBoxSize: [box],
    }], this);
  }
}

function Host() {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);
  return (
    <ThemeProvider theme={theme}>
      <button type="button" ref={setAnchor} onClick={() => setOpen(true)}>
        Link signal
      </button>
      <SignalSearchOverlay
        open={open}
        anchorEl={anchor}
        onClose={() => setOpen(false)}
        onPick={() => {}}
        signals={signals}
      />
    </ThemeProvider>
  );
}

function pickerPaper(): HTMLElement {
  const paper = screen.getByTestId('signal-picker-grip').closest<HTMLElement>('.MuiPopover-paper');
  if (!paper) throw new Error('Signal picker: the Popover paper did not mount.');
  return paper;
}

function finishGrow(paper: HTMLElement): void {
  // Grow uses the theme's auto duration for the paper's clientHeight.
  const duration = theme.transitions.getAutoHeightDuration(paper.clientHeight);
  act(() => { vi.advanceTimersByTime(duration); });
}

function expectOptions(list: HTMLElement, opening: string): void {
  for (const { name } of signals) {
    expect(
      within(list).queryByRole('option', { name }),
      `Signal picker: option "${name}" is missing on ${opening}.`,
    ).not.toBeNull();
  }
}

afterEach(() => {
  try {
    cleanup();
  } finally {
    window.ResizeObserver = originalResizeObserver;
    ControlledResizeObserver.instances.length = 0;
    try {
      if (vi.isFakeTimers()) vi.clearAllTimers();
    } finally {
      vi.useRealTimers();
    }
  }
});

it('shows signal options after reopening following a detached scroll element resize to zero', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  window.ResizeObserver = ControlledResizeObserver;
  render(<Host />);

  fireEvent.click(screen.getByRole('button', { name: 'Link signal' }));
  const firstList = screen.getByRole('listbox', { name: 'Signals' });
  const firstPaper = pickerPaper();
  finishGrow(firstPaper);
  act(() => { ControlledResizeObserver.flush(); });
  expectOptions(firstList, 'first opening');
  expect(firstList.offsetHeight, 'Signal picker: the initial viewport must have a real height.').toBeGreaterThan(0);
  const observer = ControlledResizeObserver.instances.find(instance => instance.targets.has(firstList));
  if (!observer) throw new Error('Signal picker: no ResizeObserver observes the initial scroll element.');

  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Search signals' }), { key: 'Escape' });
  expect(within(firstList).queryAllByRole('option', { hidden: true })).toHaveLength(signals.length);
  finishGrow(firstPaper);
  expect(firstList.isConnected, 'Signal picker: Grow exit must detach the old list before resizing it.').toBe(false);
  expect(firstPaper.isConnected, 'Signal picker: Grow exit must remove the old paper.').toBe(false);

  act(() => { observer.deliverZero(firstList); });

  fireEvent.click(screen.getByRole('button', { name: 'Link signal' }));
  const reopenedList = screen.getByRole('listbox', { name: 'Signals' });
  expect(reopenedList, 'Signal picker: reopening must mount a new scroll element.').not.toBe(firstList);
  finishGrow(pickerPaper());
  act(() => { ControlledResizeObserver.flush(); });
  expectOptions(reopenedList, 'reopening after the detached list reported zero size');
});

it('shows signal options through three consecutive reopenings after detached resizes to zero', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  window.ResizeObserver = ControlledResizeObserver;
  render(<Host />);

  fireEvent.click(screen.getByRole('button', { name: 'Link signal' }));
  let list = screen.getByRole('listbox', { name: 'Signals' });
  let paper = pickerPaper();
  finishGrow(paper);
  act(() => { ControlledResizeObserver.flush(); });
  expectOptions(list, 'first opening');

  for (let reopening = 1; reopening <= 3; reopening++) {
    const previousList = list;
    const observer = ControlledResizeObserver.instances.find(instance => instance.targets.has(previousList));
    if (!observer) throw new Error('Signal picker: no ResizeObserver observes the scroll element.');

    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Search signals' }), { key: 'Escape' });
    finishGrow(paper);
    expect(previousList.isConnected, 'Signal picker: Grow exit must detach the old list before resizing it.').toBe(false);
    expect(paper.isConnected, 'Signal picker: Grow exit must remove the old paper.').toBe(false);
    act(() => { observer.deliverZero(previousList); });

    fireEvent.click(screen.getByRole('button', { name: 'Link signal' }));
    list = screen.getByRole('listbox', { name: 'Signals' });
    expect(list, 'Signal picker: reopening must mount a new scroll element.').not.toBe(previousList);
    paper = pickerPaper();
    finishGrow(paper);
    act(() => { ControlledResizeObserver.flush(); });
    expectOptions(list, `reopening ${reopening} after the detached list reported zero size`);
  }
});
