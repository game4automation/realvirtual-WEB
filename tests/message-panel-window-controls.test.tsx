// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 (Codex P1-6) — the message column's toggle and X (ui-surfaces
 * W2/W7/W12) on desktop AND mobile, and the Maintenance panel's X.
 *
 *  - Expanded: the toggle is pressed, the X is labelled "Close"; either one
 *    closes the column, the toggle (now not pressed) brings it back.
 *  - Mobile honours the closed state: the cards leave, only the toggle stays.
 *  - The Maintenance X runs `plugin.exitMaintenance()`, the panel's own exit path.
 *  - Toggle and X only while at least one card renders something: entries whose
 *    component renders `null` (alarm/collision/drop cards without a finding) left
 *    bare buttons over an empty column (Thomas 2026-12-03).
 */

import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { ErrorStore } from '../src/core/engine/rv-error-store';
import { MessagePanel } from '../src/core/hmi/MessagePanel';
import { MaintenancePanel } from '../src/core/hmi/MaintenancePanelBody';
import { getMessagePanelMinimized, toggleMessagePanelMinimized } from '../src/core/hmi/message-panel-store';
import type { RVViewer } from '../src/core/rv-viewer';

const env = vi.hoisted(() => ({
  mobile: false,
  maintenance: 'idle' as string,
  entries: null as null | { pluginId: string; component: () => unknown }[],
}));

vi.mock('../src/hooks/use-slot', () => ({ useSlot: () => env.entries ?? [
  { pluginId: 'ordinary-message', component: () => <div>Ordinary message</div> },
] }));
vi.mock('../src/hooks/use-mobile-layout', () => ({ useMobileLayout: () => env.mobile }));
vi.mock('../src/hooks/use-viewport-insets', () => ({ useViewportInsets: () => ({ top: 0 }) }));
vi.mock('../src/hooks/use-maintenance-mode', () => ({ useMaintenanceMode: () => ({ mode: env.maintenance }), useMaintenanceInEditor: () => false }));

function mount(viewer: Partial<RVViewer> = {}) {
  const v = { errorStore: new ErrorStore(), getPlugin: () => undefined, ...viewer } as unknown as RVViewer;
  return render(<ThemeProvider theme={rvDarkTheme}>
    <RVViewerProvider value={v}><MessagePanel /></RVViewerProvider>
  </ThemeProvider>);
}

const toggle = () => screen.getByTestId('messages-toggle');

beforeEach(() => { env.mobile = false; env.maintenance = 'idle'; env.entries = null; });
afterEach(() => {
  cleanup();
  if (getMessagePanelMinimized()) toggleMessagePanelMinimized();
});

describe.each([false, true])('message column toggle + X (mobile=%s)', (mobile) => {
  beforeEach(() => { env.mobile = mobile; });

  it('expanded: pressed toggle and an X "Close"; the X closes, the toggle reopens', () => {
    mount();
    expect(screen.getByText('Ordinary message')).toBeTruthy();
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(getMessagePanelMinimized()).toBe(true);
    expect(toggle()).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    fireEvent.click(toggle());
    expect(getMessagePanelMinimized()).toBe(false);
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
  });

  it('the toggle closes like the X does', () => {
    mount();
    fireEvent.click(toggle());
    expect(getMessagePanelMinimized()).toBe(true);
    expect(toggle()).toHaveAttribute('aria-pressed', 'false');
  });
});

describe('mobile honours the closed state (Codex P1-6)', () => {
  it('closed: the cards leave, only the toggle stays; reopened: they are back', () => {
    env.mobile = true;
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    // Closed, the cards stay mounted but hidden: their content keeps the toggle.
    expect(screen.getByText('Ordinary message')).not.toBeVisible();
    expect(toggle()).toBeTruthy();
    fireEvent.click(toggle());
    expect(screen.getByText('Ordinary message')).toBeVisible();
  });
});

describe.each([
  ['desktop', false, false],
  ['desktop minimized', false, true],
  ['mobile', true, false],
  ['mobile closed', true, true],
])('no card content, no controls (%s)', (_label, mobile, closed) => {
  beforeEach(() => {
    env.mobile = mobile;
    if (closed) toggleMessagePanelMinimized();
  });

  it('entries that render null leave neither toggle nor X', () => {
    env.entries = [
      { pluginId: 'web-error', component: () => null },
      { pluginId: 'collision-alert', component: () => null },
    ];
    mount();
    expect(screen.queryByTestId('messages-toggle')).toBeNull();
    expect(screen.queryByTestId('messages-close')).toBeNull();
  });

  it('the controls come with the first card that renders and go with the last', async () => {
    let show: (on: boolean) => void = () => {};
    function LateCard() {
      const [on, setOn] = useState(false);
      show = setOn;
      return on ? <div>Late alarm</div> : null;
    }
    env.entries = [
      { pluginId: 'web-error', component: () => null },
      { pluginId: 'late', component: LateCard },
    ];
    mount();
    expect(screen.queryByTestId('messages-toggle')).toBeNull();
    // The MutationObserver reports asynchronously, hence the waits.
    act(() => show(true));
    expect(await screen.findByTestId('messages-toggle')).toHaveAttribute('aria-pressed', closed ? 'false' : 'true');
    act(() => show(false));
    await waitFor(() => expect(screen.queryByTestId('messages-toggle')).toBeNull());
  });
});

describe('Maintenance X (W2/W12)', () => {
  it('"Close" runs plugin.exitMaintenance()', () => {
    env.maintenance = 'dialog';
    const plugin = { getState: () => ({ procedure: null }), exitMaintenance: vi.fn() };
    const v = { errorStore: new ErrorStore(), getPlugin: (id: string) => (id === 'maintenance' ? plugin : undefined) } as unknown as RVViewer;
    render(<ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={v}><MaintenancePanel /></RVViewerProvider>
    </ThemeProvider>);
    const close = screen.getByTestId('maintenance-close');
    expect(close).toHaveAttribute('aria-label', 'Close');
    fireEvent.click(close);
    expect(plugin.exitMaintenance).toHaveBeenCalledOnce();
  });
});
