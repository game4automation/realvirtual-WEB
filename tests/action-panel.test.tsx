// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PlayArrow } from '@mui/icons-material';
import { ActionBar, ActionBarButton, ActionPanel } from '../src/core/hmi/ActionPanel';
import {
  getPanelState, loadPanelOrientation, migratePanelKeys, subscribePanelGeometry,
} from '../src/core/hmi/floating-panel-store';

vi.mock('../src/hooks/use-mobile-layout', async importOriginal => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

const observers = new Map<Element, ResizeObserverCallback>();
class PanelObserver {
  constructor(private callback: ResizeObserverCallback) {}
  observe(el: Element) { observers.set(el, this.callback); }
  unobserve(el: Element) { observers.delete(el); }
  disconnect() {
    for (const [el, callback] of observers) if (callback === this.callback) observers.delete(el);
  }
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', PanelObserver);
});
afterEach(() => {
  cleanup();
  observers.clear();
  vi.unstubAllGlobals();
  localStorage.clear();
});

function resizeBody(width: number, height: number) {
  const panel = screen.getByRole('region', { name: 'Actions' });
  const body = panel.querySelector('[id^="rv-panel-content-"]')!;
  const callback = observers.get(body)!;
  act(() => callback([{ target: body, contentRect: new DOMRect(0, 0, width, height) } as ResizeObserverEntry],
    new ResizeObserver(callback)));
}

const column = 'Arrange buttons in a column';
const row = 'Arrange buttons in a row';
const switchTo = (name: string) => screen.getByRole('button', { name });
const run = () => screen.getByRole('button', { name: 'Run' });
function renderPanel(panelId: string) {
  return render(
    <ActionPanel title="Actions" panelId={panelId} buttonCount={4}
      defaultPosition={{ x: 32, y: 64 }} defaultSize={{ w: 640, h: 128 }}>
      <ActionBarButton icon={<PlayArrow />} title="Run" variant="primary" testId="run" onClick={vi.fn()} />
      {['Pause', 'Stop', 'Reset'].map(title => (
        <ActionBarButton key={title} icon={<PlayArrow />} title={title} variant="secondary" testId={title} onClick={vi.fn()} />
      ))}
    </ActionPanel>,
  );
}

describe('ActionPanel', () => {
  it('follows the available body, including after collapse, without saving an automatic choice', () => {
    renderPanel('auto-actions');
    expect(screen.queryByLabelText('Close')).toBeNull();
    expect(document.querySelector('[data-resize-handle]')).toBeTruthy();
    resizeBody(600, 100);
    expect(switchTo(column).title).toBe(column);
    expect(getComputedStyle(run()).flexDirection).toBe('column');
    expect(getComputedStyle(run().parentElement!.parentElement!).flexDirection).toBe('row');
    resizeBody(260, 400);
    expect(switchTo(row).title).toBe(row);
    expect(getComputedStyle(run()).flexDirection).toBe('row');
    expect(getComputedStyle(run().parentElement!.parentElement!).flexDirection).toBe('column');
    fireEvent.click(switchTo('Collapse panel'));
    expect(screen.queryByTestId('run')).toBeNull();
    fireEvent.click(switchTo('Expand panel'));
    resizeBody(500, 140);
    expect(switchTo(column)).toBeTruthy();
    resizeBody(300, 300);
    expect(switchTo(row)).toBeTruthy();
    expect(loadPanelOrientation('auto-actions')).toBeNull();
  });

  it('reshapes through the geometry store at the current position and restores the explicit choice', () => {
    const id = 'manual-actions';
    const view = renderPanel(id);
    resizeBody(600, 100);
    const changed = vi.fn();
    const off = subscribePanelGeometry(id, changed);
    try {
      const { x, y } = getPanelState(id).rect!;
      fireEvent.click(switchTo(column));
      expect(changed).toHaveBeenCalledWith({ rect: [x, y, 280, 260] });
      expect(localStorage.getItem('rv-panel-orientation:' + id)).toBe('column');
      expect(localStorage.getItem('rv-panel-orientation:Actions')).toBeNull();
      expect(switchTo(row).title).toBe(row);
      view.unmount();
      renderPanel(id);
      expect(getComputedStyle(run()).flexDirection).toBe('row');
      const current = getPanelState(id).rect!;
      fireEvent.click(switchTo(row));
      expect(changed).toHaveBeenLastCalledWith({ rect: [current.x, current.y, 640, 128] });
      expect(loadPanelOrientation(id)).toBe('row');
      expect(switchTo(column).title).toBe(column);
    } finally { off(); }
  });

  it('migrates a previous orientation once and ignores corrupt values', () => {
    localStorage.setItem('rv-panel-orientation:Previous', 'column');
    migratePanelKeys('Previous', 'new-id');
    expect(loadPanelOrientation('Previous')).toBeNull();
    expect(loadPanelOrientation('new-id')).toBe('column');
    localStorage.setItem('rv-panel-orientation:new-id', 'diagonal');
    expect(loadPanelOrientation('new-id')).toBeNull();
  });
});

describe('ActionBarButton', () => {
  it('has a touch target, a labelled action and a subline and forwards command data', () => {
    const onClick = vi.fn();
    render(
      <ActionBar orientation="column">
        <ActionBarButton icon={<PlayArrow />} title="Run" subline="Ready" variant="secondary" testId="run"
          onClick={onClick} dataAttrs={{ 'data-rv-command-id': 'cycle.start' }} />
      </ActionBar>,
    );
    expect(getComputedStyle(run()).minHeight).toBe('44px');
    expect(screen.getByTestId('run-subline').textContent).toBe('Ready');
    expect(run().getAttribute('aria-describedby')).toBe(screen.getByTestId('run-subline').id);
    expect(run().getAttribute('data-rv-command-id')).toBe('cycle.start');
    fireEvent.click(run());
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('describes a disabled action and shows its reason on keyboard focus without invoking it', async () => {
    const onClick = vi.fn();
    render(<ActionBarButton icon={<PlayArrow />} title="Run" subline="Stopped" variant="primary" disabled
      reason="Select a cycle first" onClick={onClick} testId="run" />);
    expect(run().getAttribute('aria-disabled')).toBe('true');
    const ids = run().getAttribute('aria-describedby')!.split(' ');
    expect(ids.map(id => document.getElementById(id)?.textContent)).toEqual(['Stopped', 'Select a cycle first']);
    fireEvent.keyDown(document, { key: 'Tab' });
    act(() => run().focus());
    expect(document.activeElement).toBe(run());
    expect((await screen.findByRole('tooltip')).textContent).toBe('Select a cycle first');
    expect(run().getAttribute('aria-describedby')).toBe(ids.join(' '));
    fireEvent.click(run());
    expect(onClick).not.toHaveBeenCalled();
  });

  it('also shows the refusal on hover and announces a repeated reason only once', async () => {
    render(<ActionBarButton icon={<PlayArrow />} title="Run" variant="primary" disabled
      subline="Select a cycle first" reason="Select a cycle first" onClick={vi.fn()} testId="run" />);
    expect(run().getAttribute('aria-describedby')).toBe(screen.getByTestId('run-subline').id);
    fireEvent.mouseOver(run());
    expect((await screen.findByRole('tooltip')).textContent).toBe('Select a cycle first');
  });
});
