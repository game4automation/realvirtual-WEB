// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The "Performance" row of the CONNECT panel (plan-2359): a view of `connect.performance.set`.
 * Without a connected gateway, or with one that does not report the level, the control is locked
 * and says why; with a reported level the matching option is selected and described.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { ConnectPerformanceRow, CONNECT_PERFORMANCE_DESCRIPTIONS } from '../src/core/hmi/connect-performance-row';
import { applyConnectPerformanceFromHealth, resetConnectPerformance } from '../src/core/hmi/connect-performance';
import { configureDocumentLease, resetConnectDocumentLease, setConnectWebDocument } from '../src/core/hmi/connect-document-lease';

const viewer = { modes: { activeMode: 'hmi' } } as unknown as RVViewer;
beforeEach(() => { resetConnectPerformance(); resetConnectDocumentLease(); });
afterEach(() => { cleanup(); resetConnectPerformance(); resetConnectDocumentLease(); });

describe('ConnectPerformanceRow', () => {
  it('is locked with a visible reason when no gateway is connected', async () => {
    render(<ConnectPerformanceRow viewer={viewer} />);
    const low = await screen.findByRole('button', { name: 'Low' });
    const high = screen.getByRole('button', { name: 'High' });
    await waitFor(() => expect((low as HTMLButtonElement).disabled).toBe(true));
    expect((high as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Realtime' }) as HTMLButtonElement).disabled).toBe(true);
    expect(await screen.findByText(/Not connected to a CONNECT gateway/)).toBeTruthy();
  });

  it('shows the reported level and its description', async () => {
    applyConnectPerformanceFromHealth('High');
    render(<ConnectPerformanceRow viewer={viewer} />);
    const high = await screen.findByRole('button', { name: 'High' });
    expect(high.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByRole('button', { name: 'Low' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText(CONNECT_PERFORMANCE_DESCRIPTIONS.High)).toBeTruthy();
  });

  it('shows Low for a level this browser does not know', async () => {
    applyConnectPerformanceFromHealth('Turbo');
    render(<ConnectPerformanceRow viewer={viewer} />);
    const low = await screen.findByRole('button', { name: 'Low' });
    expect(low.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText(CONNECT_PERFORMANCE_DESCRIPTIONS.Low)).toBeTruthy();
  });

  it('selects Realtime and describes its rate and CPU cost', async () => {
    applyConnectPerformanceFromHealth('Realtime');
    render(<ConnectPerformanceRow viewer={viewer} />);
    const realtime = await screen.findByRole('button', { name: 'Realtime' });
    expect(realtime.getAttribute('aria-pressed')).toBe('true');
    for (const level of ['Low', 'High']) expect(screen.getByRole('button', { name: level }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText(CONNECT_PERFORMANCE_DESCRIPTIONS.Realtime).textContent).toMatch(/250 Hz.*four times/);
  });

  it('explains a foreign tab and removes the hint when model values become allowed', async () => {
    configureDocumentLease(true);
    setConnectWebDocument({ projectId: 'project', documentId: 'other' });
    applyConnectPerformanceFromHealth('Realtime');
    render(<ConnectPerformanceRow viewer={viewer} />);
    expect(await screen.findByText('Realtime applies in the tab that controls CONNECT.')).toBeTruthy();
    act(() => configureDocumentLease(false));
    await waitFor(() => expect(screen.queryByText('Realtime applies in the tab that controls CONNECT.')).toBeNull());
  });
});
