// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { RVViewer } from '../src/core/rv-viewer';
import ConnectWriteSeatNotice from '../src/core/hmi/ConnectWriteSeatNotice';
import { rvDarkTheme } from '../src/core/hmi/theme';
import {
  getConnectWriteSeat, requestWriteSeatTakeover, resetConnectWriteSeat,
  setConnectSeatTransport, updateConnectWriteSeat,
} from '../src/core/hmi/connect-write-seat';

const viewer = { modes: { activeMode: 'hmi' } } as unknown as RVViewer;

function renderNotice() {
  return render(<ThemeProvider theme={rvDarkTheme}><ConnectWriteSeatNotice viewer={viewer} /></ThemeProvider>);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-15T12:00:00Z'));
  resetConnectWriteSeat();
  updateConnectWriteSeat({ type: 'write_seat', mine: false, holder: 'previous-tab', max: 1, used: 1 });
  setConnectSeatTransport(async () => ({ type: 'write_seat_takeover_result', requestId: 'take',
    ok: false, reason: 'hold', retryAfterMs: 37000, takenOverAgoMs: 23000 }));
});

afterEach(() => {
  cleanup();
  resetConnectWriteSeat();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('plan-2400 Phase 4: write seat takeover hold', () => {
  it('states the takeover age and counts down the remaining hold time', async () => {
    await requestWriteSeatTakeover({});
    renderNotice();
    expect(screen.getByText('Write seat taken over 23 s ago, available in 37 s.')).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });

    expect(screen.getByText('Write seat taken over 33 s ago, available in 27 s.')).toBeTruthy();
    expect(screen.queryByText('Write seat taken over 23 s ago, available in 37 s.')).toBeNull();
  });

  it('keeps the takeover button visible and enables it when the hold expires', async () => {
    await requestWriteSeatTakeover({});
    renderNotice();
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Take over write seat' });
    expect(button.disabled).toBe(true);

    await act(async () => { await vi.advanceTimersByTimeAsync(36000); });
    expect(screen.getByRole('button', { name: 'Take over write seat' })).toBe(button);
    expect(button.disabled).toBe(true);
    expect(screen.getByText('Write seat taken over 59 s ago, available in 1 s.')).toBeTruthy();

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(button.disabled).toBe(false);
    expect(screen.queryByText(/Write seat taken over/)).toBeNull();
    expect(getConnectWriteSeat().holdUntil).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not retain a static hold error after a confirmed takeover refusal', async () => {
    renderNotice();
    await act(async () => { screen.getByRole('button', { name: 'Take over write seat' }).click(); });
    await act(async () => { screen.getByRole('button', { name: 'Take over' }).click(); });
    expect(screen.getAllByText('Write seat taken over 23 s ago, available in 37 s.')).toHaveLength(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(37000); });
    expect(screen.queryByText(/Write seat taken over/)).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Take over write seat' }).disabled).toBe(false);
  });

  it('cleans up the countdown interval when the notice unmounts', async () => {
    await requestWriteSeatTakeover({});
    const notice = renderNotice();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    notice.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
