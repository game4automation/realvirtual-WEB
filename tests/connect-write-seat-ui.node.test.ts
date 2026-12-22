// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
// Render a synchronous store snapshot in Node; the app subscribes through React in the browser.
vi.mock('react', async importOriginal => ({
  ...await importOriginal<typeof import('react')>(),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
}));
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ConnectWriteSeatNotice from '../src/core/hmi/ConnectWriteSeatNotice';
import { configureDocumentLease, resetConnectDocumentLease } from '../src/core/hmi/connect-document-lease';
import { getConnectWriteSeat, resetConnectWriteSeat, updateConnectWriteSeat, updateConnectWriteSeats } from '../src/core/hmi/connect-write-seat';

afterEach(() => { resetConnectWriteSeat(); resetConnectDocumentLease(); });
const render = () => renderToStaticMarkup(createElement(ConnectWriteSeatNotice, { viewer: null }));

describe('write-seat recovery notice', () => {
  it('notifies the displaced tab when an MCP takeover transfers its seat to another holder', () => {
    updateConnectWriteSeat({ type: 'write_seat', mine: true, max: 1, used: 1, generation: 1 });
    expect(render()).toBe('');
    // The displaced tab receives this same message for UI and MCP takeovers.
    updateConnectWriteSeat({ type: 'write_seat', mine: false, holder: 'agent-tab', max: 1, used: 1, generation: 2 });
    expect(getConnectWriteSeat()).toMatchObject({ mine: false, holder: 'agent-tab', generation: 2 });
    const html = render();
    expect(html).toContain('Write seat in use by agent-tab.');
    expect(html).toContain('This session is read-only.');
    expect(html).toContain('Take over write seat');
  });
  it('offers takeover in fail-closed state even when nobody holds the seat', () => {
    updateConnectWriteSeats({ max: 1, used: 0, generation: 1, holders: [], failClosed: true });
    const html = render();
    expect(html).toContain('No session may write');
    expect(html).toContain('Take over write seat');
  });

  it('shows the holder and takeover on a project-scoped gateway without file sync', () => {
    configureDocumentLease(true, true);
    updateConnectWriteSeats({ max: 1, used: 1, generation: 1, holders: [{ id: 'other', kind: 'web', since: '' }] });
    const html = render();
    expect(html).toContain('Write seat in use by other');
    expect(html).toContain('Take over write seat');
  });

  it('renders nothing for a free seat or the host configuration', () => {
    expect(render()).toBe('');
    updateConnectWriteSeats({ max: 1, used: 1, generation: 1, holders: [{ id: 'host', kind: 'host', since: '' }] });
    expect(render()).toBe('');
  });
});
