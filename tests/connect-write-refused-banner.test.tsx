// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import React from 'react';
import { page } from 'vitest/browser';
import * as viewportInsets from '../src/hooks/use-viewport-insets';
import { BOTTOM_BAR_HEIGHT, FLOATING_TOP_MARGIN } from '../src/core/hmi/layout-constants';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { RVViewer } from '../src/core/rv-viewer';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { ConnectWriteRefusedBannerSlot } from '../src/core/hmi/ConnectWriteRefusedBannerSlot';
import { connectModelInputs, connectWriteDrops, connectWriteRefusals, reportConnectWriteRefusal, reportConnectWriteDrop, _resetConnectStore } from '../src/core/hmi/connect-store';
import { configureDocumentLease, getConnectLease, connectModelValuesAllowed, connectLeaseSocketClosed,
  resetConnectDocumentLease, setConnectLeaseTransport, transitionConnectDocument, retryConnectDocumentLease, noteConnectLeaseHolder,
  type LeaseTransport } from '../src/core/hmi/connect-document-lease';
import { configureConnectWriteSeat, connectSeatSocketClosed, getConnectWriteSeat, resetConnectWriteSeat, setConnectSeatTransport, updateConnectWriteSeat, type SeatTransport } from '../src/core/hmi/connect-write-seat';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { CONNECT_OPEN_PANEL_COMMAND, CONNECT_WRITE_SEAT_TAKEOVER_COMMAND } from '../src/core/hmi/connect-commands';
import { _resetStore as resetVisibility, registerUIElement } from '../src/core/hmi/ui-context-store';
import { ConnectPlugin, ConnectStatusPoll, ConnectWriteRefusedBannerGate, CONNECT_WRITE_REFUSED_BANNER_ID } from '../src/plugins/connect-plugin';
import { WebSocketRealtimeInterface } from '../src/interfaces/websocket-realtime-interface';
import type { TransportOutboundMessage } from '../src/interfaces/signal-transport-core';
import { ConnectWriteDropNotice } from '../src/core/hmi/connect/connect-panel-parts';

vi.mock('../src/core/hmi/ConnectWriteRefusedBannerSlot', { spy: true });
vi.mock('../src/hooks/use-viewport-insets', { spy: true });

const documentKey = { projectId: 'project', documentId: 'model' };
const since = '2026-11-13T09:14:00Z';
let plugin: ConnectPlugin;
let viewer: RVViewer;
// The slot lazy-loads the banner body; load that chunk once up front so no test pays (and times out on) it under load.
beforeAll(async () => {
  await import('../src/core/hmi/ConnectWriteRefusedBanner');
  await import('../src/core/hmi/ConnectWriteRefusedBannerSlot');
});
function reset() {
  _resetConnectStore(); resetConnectWriteSeat(); resetConnectDocumentLease(); resetVisibility();
  connectModelInputs.set({ count: 0 }); connectWriteDrops.set({ count: 0, at: 0, cause: 'gate' });
}
beforeEach(() => {
  vi.useRealTimers(); localStorage.clear(); reset();
  viewer = { leftPanelManager: new LeftPanelManager(), modes: { activeMode: 'hmi' }, getPlugin: () => undefined } as unknown as RVViewer;
  vi.spyOn(ConnectStatusPoll.prototype, 'start').mockImplementation(() => {});
  plugin = new ConnectPlugin();
  vi.spyOn(plugin as unknown as { maybeStartRetries(): void }, 'maybeStartRetries').mockImplementation(() => {});
  plugin.init();
});
afterEach(() => {
  cleanup(); plugin.dispose(); reset(); if (vi.isFakeTimers()) vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); localStorage.clear();
});
function otherSeat(holder = 'browser abc') {
  updateConnectWriteSeat({ type: 'write_seat', mine: false, holder, since, max: 1, used: 1, generation: 1 });
  connectModelInputs.set({ count: 2 });
}
async function mount(expectBanner = true, Component = ConnectWriteRefusedBannerSlot) {
  const view = render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}>
    <Component viewer={viewer} />
  </RVViewerProvider></ThemeProvider>);
  if (expectBanner) await screen.findByTestId('connect-write-refused-banner');
  return view;
}
const banner = () => screen.queryByTestId('connect-write-refused-banner');
async function click(name: string) { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); }
async function takeOver() {
  await click('Take over');
  await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Take over' })); });
}
function transport(leaseId?: string): SeatTransport {
  const fn = vi.fn(async () => ({ type: 'write_seat_takeover_result' as const, requestId: 'take', ok: true,
    generation: 2, ...(leaseId ? { leaseId, webDocument: documentKey } : {}) }));
  setConnectSeatTransport(fn);
  return fn;
}
async function foreignLease(): Promise<LeaseTransport> {
  configureDocumentLease(true);
  const fn: LeaseTransport = vi.fn(async () => ({ type: 'lease_result' as const, requestId: 'lease', ok: false,
    reason: 'held-by-other', holder: 'browser lease', since, webDocument: documentKey }));
  setConnectLeaseTransport(fn);
  await transitionConnectDocument(documentKey);
  return fn;
}
function facade() {
  const stream = new WebSocketRealtimeInterface();
  stream.setProviderProvenanceEnabled(false);
  return stream as unknown as { handleTransportMessage(message: TransportOutboundMessage): void;
    leaseRequests: Map<string, { timer: ReturnType<typeof setTimeout>; resolve(message: unknown): void }> };
}

describe('CONNECT write refused banner', () => {
  it.each(['risk_not_accepted', 'risk_reload_required'] as const)('renders %s from the transport without changing ownership', async reason => {
    otherSeat();
    await foreignLease();
    const seat = getConnectWriteSeat();
    const lease = getConnectLease();
    render(<ThemeProvider theme={rvDarkTheme}><ConnectWriteDropNotice /></ThemeProvider>);
    await act(async () => facade().handleTransportMessage({ type: 'write_refused', count: 1, reason }));
    const notice = screen.getByRole('alert');
    expect(notice.textContent).toContain(reason === 'risk_not_accepted' ? 'confirm in the CONNECT tray icon' : 'Safe use confirmed');
    expect(notice.textContent).not.toContain('another session');
    expect(notice.textContent).not.toContain('browser abc');
    expect(getConnectWriteSeat()).toMatchObject({ mine: seat.mine, holder: seat.holder, generation: seat.generation });
    expect(getConnectLease()).toEqual(lease);
    if (reason === 'risk_reload_required') expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy();
    else expect(notice.textContent).toContain('/setup/risk');
  });

  it('plan-951: a foreign seat and cyclic drops show nothing without an explicit refusal', async () => {
    otherSeat(); reportConnectWriteDrop(100, 'gate'); await mount(false);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(screen.queryByTestId('connect-write-status-line')).toBeNull();
    expect(banner()).toBeNull();
  });
  // The slot arms its expiry timer under real time; a fresh refusal re-arms it under the fake clock (as the expiry test below does).
  async function expireBanner() {
    vi.useFakeTimers();
    await act(async () => { reportConnectWriteRefusal(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(banner()).toBeNull();
  }
  const statusLine = () => screen.queryByTestId('connect-write-status-line');
  it('plan-951: after the banner the quiet status line stays and can be closed', async () => {
    otherSeat(); reportConnectWriteRefusal(); await mount();
    await expireBanner();
    const status = statusLine()!;
    const time = new Date(since).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    expect(status.textContent).toContain(`Read-only. Live commissioning runs in browser abc since ${time}.`);
    expect(status.getAttribute('role')).toBe('status');
    await click('Close read-only notice');
    expect(statusLine()).toBeNull();
  });
  it('plan-951: Escape closes the status line; a new holder or a new refusal brings the notice back', async () => {
    otherSeat(); reportConnectWriteRefusal(); await mount();
    await expireBanner();
    expect(statusLine()).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(statusLine()).toBeNull();
    await act(async () => otherSeat('browser next'));
    expect(statusLine()).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(statusLine()).toBeNull();
    await act(async () => reportConnectWriteRefusal());
    expect(banner()).toBeTruthy(); // the banner comes first, the line follows once it expires
  });
  it('plan-951: closing the banner also keeps the status line that follows it away', async () => {
    otherSeat(); reportConnectWriteRefusal(); await mount();
    await click('Close write refused notice');
    vi.useFakeTimers();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(banner()).toBeNull();
    expect(statusLine()).toBeNull();
  });
  it('plan-951: taking over the seat removes the status line', async () => {
    otherSeat(); reportConnectWriteRefusal(); await mount();
    await expireBanner();
    expect(statusLine()).toBeTruthy();
    transport();
    await click('Take over write seat');
    await act(async () => { fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Take over' })); });
    expect(statusLine()).toBeNull();
  });
  it('queries enablement quietly and shows a banner only after a writing command dispatch', async () => {
    const store = new SignalStore();
    store.register('Start', 'Machine/Start', false, 'PLCInputBool');
    viewer = { ...viewer, signalStore: store } as RVViewer;
    ensureSimCommandsRegistered(); otherSeat(); await mount(false);
    expect(screen.queryByTestId('connect-write-status-line')).toBeNull();
    await vi.dynamicImportSettled(); // the refusal wiring is a lazy module (plan-2400)
    const args = { name: 'Start', value: true };
    const enabled = commandRegistry.enabled('signal.setBool', args, viewer);
    expect(enabled).toEqual({ reason: expect.stringContaining('WRITE_SEAT_IN_USE:') });
    expect(connectWriteRefusals.getSnapshot().count).toBe(0);
    expect(banner()).toBeNull();
    await act(async () => {
      expect(await commandRegistry.execute('signal.setBool', args, { origin: 'ui', viewer }))
        .toMatchObject({ ok: false, kind: 'disabled', reason: enabled === true ? '' : enabled.reason });
    });
    expect(await screen.findByTestId('connect-write-refused-banner')).toBeTruthy();
    expect(store.get('Start')).toBe(false);
    expect(connectWriteRefusals.getSnapshot().count).toBe(1);
  });
  it('fills a 390px viewport and keeps action labels on one line', async () => {
    const original = { width: window.innerWidth, height: window.innerHeight };
    try {
      await page.viewport(390, 720);
      vi.spyOn(viewportInsets, 'useViewportInsets').mockReturnValue({ left: 0, right: 0, top: 0 });
      otherSeat(); reportConnectWriteRefusal(); await mount();
      const bounds = banner()!.getBoundingClientRect();
      expect(bounds.width).toBeGreaterThanOrEqual(360);
      expect(bounds.left).toBeGreaterThanOrEqual(0);
      expect(bounds.right).toBeLessThanOrEqual(390);
      // Phones: the top-left cluster wraps to two rows, the notice sits below both.
      expect(bounds.top).toBe(2 * BOTTOM_BAR_HEIGHT + FLOATING_TOP_MARGIN);
      for (const name of ['Take over', 'Show details']) {
        const button = within(banner()!).getByRole('button', { name });
        const style = getComputedStyle(button);
        const contentHeight = button.getBoundingClientRect().height
          - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)
          - parseFloat(style.borderTopWidth) - parseFloat(style.borderBottomWidth);
        expect(style.whiteSpace).toBe('nowrap');
        expect(contentHeight).toBeLessThanOrEqual(parseFloat(style.lineHeight) + 1);
      }
    } finally {
      await page.viewport(original.width, original.height);
    }
  });
  it('centers between viewport insets below the floating control row', async () => {
    const original = { width: window.innerWidth, height: window.innerHeight };
    try {
      await page.viewport(1280, 720);
      const insets = { left: 406, right: 240, top: 40 };
      vi.spyOn(viewportInsets, 'useViewportInsets').mockReturnValue(insets);
      otherSeat(); reportConnectWriteRefusal(); await mount();
      const bounds = banner()!.getBoundingClientRect();
      expect(bounds.left + bounds.width / 2).toBeCloseTo((insets.left + 1280 - insets.right) / 2, 0);
      expect(bounds.width).toBeCloseTo(560, 0);
      expect(bounds.top).toBe(insets.top + BOTTOM_BAR_HEIGHT + FLOATING_TOP_MARGIN);
      expect(getComputedStyle(banner()!).backdropFilter).toContain('blur(');
      expect(getComputedStyle(banner()!).boxShadow).toBe('none');
    } finally {
      await page.viewport(original.width, original.height);
    }
  });
  it('keeps the lazy slot unmounted without a trigger and shows it after a trigger', async () => {
    const slot = await import('../src/core/hmi/ConnectWriteRefusedBannerSlot');
    const renderSlot = vi.mocked(slot.ConnectWriteRefusedBannerSlot);
    renderSlot.mockClear();
    await mount(false, ConnectWriteRefusedBannerGate);
    expect(renderSlot).not.toHaveBeenCalled();
    expect(banner()).toBeNull();
    await act(async () => otherSeat());
    // plan-951: ownership alone mounts nothing; only a refusal of this tab does.
    expect(screen.queryByTestId('connect-write-status-line')).toBeNull();
    expect(renderSlot).not.toHaveBeenCalled();
    await act(async () => reportConnectWriteRefusal());
    expect(await screen.findByTestId('connect-write-refused-banner')).toBeTruthy();
    expect(renderSlot).toHaveBeenCalled();
  });
  it('shows holder and local time in a polite status', async () => {
    otherSeat(); reportConnectWriteRefusal(); await mount();
    const time = new Date(since).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    expect(banner()?.textContent).toContain(`Another browser tab or window controls this gateway (browser abc, since ${time}). Close the other tab, or take over here.`);
    expect(banner()?.getAttribute('role')).toBe('status');
    expect(banner()?.getAttribute('aria-live')).toBe('polite');
  });
  it('expires an explicit refusal after five seconds while the foreign seat remains', async () => {
    otherSeat(); reportConnectWriteRefusal(); await mount();
    vi.useFakeTimers();
    await act(async () => {
      reportConnectWriteRefusal();
    });
    expect(banner()).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(banner()).toBeNull();
    expect(screen.queryByTestId('connect-write-status-line')).toBeTruthy();
  });
  it('hides immediately when the seat becomes ours', async () => {
    otherSeat(); reportConnectWriteRefusal(); await mount();
    await act(async () => updateConnectWriteSeat({ type: 'write_seat', mine: true, max: 1, used: 1, generation: 2 }));
    expect(banner()).toBeNull();
  });
  it.each([false, true])('acknowledges fresh drops after seat takeover without lease (project scoped %s)', async projectScoped => {
    configureDocumentLease(projectScoped, projectScoped);
    otherSeat(); reportConnectWriteDrop(2, 'gate'); const send = transport(); reportConnectWriteRefusal(); await mount();
    const execute = vi.spyOn(commandRegistry, 'execute');
    await takeOver();
    expect(send).toHaveBeenCalledWith({ type: 'write_seat_takeover' });
    expect(execute).toHaveBeenCalledWith(CONNECT_WRITE_SEAT_TAKEOVER_COMMAND, {}, { origin: 'ui', viewer });
    expect(connectWriteDrops.getSnapshot().count).toBe(0); expect(banner()).toBeNull();
  });
  it('retains drops and removes takeover when a required lease remains foreign, including lease retry', async () => {
    await foreignLease(); otherSeat(); reportConnectWriteDrop(2, 'gate'); transport(); reportConnectWriteRefusal(); await mount();
    await takeOver();
    expect(connectWriteDrops.getSnapshot().count).toBe(2); expect(banner()).toBeTruthy();
    expect(within(banner()!).queryByRole('button', { name: 'Take over' })).toBeNull(); // the closing dialog keeps its own button in the portal
    // Exercise the facade branch that previously turned held-by-other into a seat loss.
    const internal = facade();
    internal.leaseRequests.set('retry', { timer: setTimeout(() => {}, 1000), resolve: () => {} });
    await act(async () => {
      internal.handleTransportMessage({ type: 'lease_result', requestId: 'retry', ok: false, reason: 'held-by-other', holder: 'browser lease', since });
      await retryConnectDocumentLease();
    });
    expect(getConnectWriteSeat().mine).toBe(true); expect(banner()).toBeTruthy();
    expect(within(banner()!).queryByRole('button', { name: 'Take over' })).toBeNull();
  });
  it('recovers a paused background owner without waiting for discovery or drops', async () => {
    await foreignLease(); configureConnectWriteSeat(); connectModelInputs.set({ count: 2 });
    const send = transport('new-lease'); reportConnectWriteRefusal(); await mount();
    expect(banner()?.textContent).toContain('browser lease');
    expect(banner()).toBeTruthy(); expect(connectWriteDrops.getSnapshot().count).toBe(0);
    await takeOver();
    expect(send).toHaveBeenCalledWith({ type: 'write_seat_takeover', ...documentKey });
    expect(getConnectLease()).toMatchObject({ leaseId: 'new-lease', holder: null, since: null });
    expect(connectModelValuesAllowed()).toBe(true); expect(banner()).toBeNull();
  });
  it('clears both holder stores on reconnect', async () => {
    const lease = await foreignLease(); otherSeat(); const seat = transport(); reportConnectWriteRefusal(); await mount();
    await expireBanner();
    expect(statusLine()).toBeTruthy();
    await act(async () => { connectSeatSocketClosed(seat); connectLeaseSocketClosed(lease); });
    expect(banner()).toBeNull(); expect(statusLine()).toBeNull(); expect(getConnectLease().holder).toBeNull(); expect(getConnectWriteSeat().holder).toBeNull();
  });
  it('stores current lease refusal attribution from the transport', () => {
    facade().handleTransportMessage({ type: 'write_refused', reason: 'lease', count: 1, holder: 'browser current', since });
    expect(getConnectLease()).toMatchObject({ holder: 'browser current', since });
  });
  it('ignores stale refusal holders before updating the lease store', () => {
    otherSeat(); noteConnectLeaseHolder('current', since);
    facade().handleTransportMessage({ type: 'write_refused', reason: 'lease', count: 1, holder: 'old', generation: 0 });
    expect(getConnectLease().holder).toBe('current');
  });
  it('ignores the lease branch on project scoped gateways', async () => {
    await foreignLease(); configureDocumentLease(true, true); connectModelInputs.set({ count: 2 }); await mount(false);
    expect(banner()).toBeNull();
    await act(async () => otherSeat()); reportConnectWriteRefusal();
    expect(await screen.findByTestId('connect-write-refused-banner')).toBeTruthy();
  });
  it('does not warn after stream detachment removes model inputs', async () => {
    otherSeat(); reportConnectWriteRefusal(); await mount();
    await act(async () => connectModelInputs.set({ count: 0 })); expect(banner()).toBeNull();
  });
  it('uses the command disabled reason as tooltip', async () => {
    otherSeat(); vi.spyOn(commandRegistry, 'enabled').mockReturnValue({ reason: 'Recovery unavailable' }); reportConnectWriteRefusal(); await mount();
    const button = screen.getByRole('button', { name: 'Take over' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    vi.useFakeTimers();
    fireEvent.mouseOver(button.parentElement!);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(screen.getByRole('tooltip').textContent).toBe('Recovery unavailable');
  });
  it('shows legacy lease text without a takeover action', async () => {
    await foreignLease(); connectModelInputs.set({ count: 2 }); reportConnectWriteRefusal(); await mount();
    expect(banner()?.textContent).toContain('Close the other tab.');
    expect(screen.queryByRole('button', { name: 'Take over' })).toBeNull();
  });
  it('omits the parentheses when the gateway has no holder', async () => {
    connectModelInputs.set({ count: 2 }); reportConnectWriteDrop(1, 'gate'); reportConnectWriteRefusal(); await mount();
    expect(banner()?.textContent).toContain('controls this gateway. Close the other tab.');
  });
  it('opens the CONNECT panel through the command registry', async () => {
    otherSeat(); reportConnectWriteRefusal(); await mount(); const execute = vi.spyOn(commandRegistry, 'execute'); await click('Show details');
    expect(execute).toHaveBeenCalledWith(CONNECT_OPEN_PANEL_COMMAND, {}, { origin: 'ui', viewer });
    expect(viewer.leftPanelManager.getSnapshot().activePanel).toBe('connect');
  });
  it('dismisses on Escape or close, and returns for a new holder or explicit refusal', async () => {
    otherSeat(); reportConnectWriteRefusal(); await mount(); fireEvent.keyDown(window, { key: 'Escape' }); expect(banner()).toBeNull();
    await act(async () => otherSeat('browser next')); expect(banner()).toBeTruthy();
    await click('Close write refused notice'); expect(banner()).toBeNull();
    await act(async () => reportConnectWriteRefusal()); expect(banner()).toBeTruthy();
  });
  it('respects the deploy visibility override', async () => {
    otherSeat(); registerUIElement(CONNECT_WRITE_REFUSED_BANNER_ID, { shownOnlyIn: ['disabled-context'] }); await mount(false);
    expect(banner()).toBeNull();
  });
  it('shows a takeover failure without losing the notice', async () => {
    otherSeat(); setConnectSeatTransport(async () => ({ type: 'write_seat_takeover_result', requestId: 'take', ok: false, reason: 'seat-unavailable' })); reportConnectWriteRefusal(); await mount();
    await takeOver(); expect(banner()?.textContent).toContain('CONNECT could not take over the write seat (seat-unavailable).');
  });
});
