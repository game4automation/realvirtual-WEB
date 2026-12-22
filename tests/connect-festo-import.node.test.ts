// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetConnectStore,
  disconnectFromServer,
  getConnectSnapshot,
  importVariableList,
  setActiveInterface,
  setServerUrl,
} from '../src/core/hmi/connect-store';

const GATEWAY = 'http://gateway.test:5100';
const VARIABLES = 'Name\tType\nStation.Ready\tBOOL';
const IMPORT_RESULT = {
  signals: [{
    displayName: 'Ready',
    symbolKey: 'Station.Ready',
    protocolAddress: 'Arp.Plc.Eclr/Station.Ready',
    browsePath: 'Station / Ready',
    dataType: 'BOOL',
    direction: 'unknown',
    currentValue: false,
  }],
  warnings: ['One unsupported variable was skipped.'],
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(() => {
  _resetConnectStore();
  setServerUrl(GATEWAY);
});

afterEach(() => {
  vi.restoreAllMocks();
  _resetConnectStore();
});

describe('connect-store.importVariableList', () => {
  it('posts the original text and maps the result into the existing signal browser', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(json(IMPORT_RESULT));

    const pending = importVariableList('festo-1', VARIABLES);
    expect(getConnectSnapshot()).toMatchObject({
      activeInterfaceId: 'festo-1', discoveryLoading: true, discoveredSignals: [],
    });
    await expect(pending).resolves.toEqual({ count: 1, warnings: IMPORT_RESULT.warnings });

    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`${GATEWAY}/discover/festo-1/import`);
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(VARIABLES);
    expect(new Headers(init?.headers).get('Content-Type')).toBe('text/plain');
    expect(getConnectSnapshot()).toMatchObject({
      activeInterfaceId: 'festo-1',
      discoveryLoading: false,
      discoveredSignals: [{ ...IMPORT_RESULT.signals[0], contract: 'current', selected: false }],
    });
  });

  it('throws the server error text and clears loading', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(json({ error: 'No PLCnext variables found in this export.' }, 400));

    await expect(importVariableList('festo-1', VARIABLES)).rejects.toThrow('No PLCnext variables found in this export.');
    expect(getConnectSnapshot()).toMatchObject({ discoveryLoading: false, discoveredSignals: [] });
  });

  it.each(['gateway change', 'disconnect'] as const)('drops a reply after a %s without changing the new browser state', async change => {
    let respond!: (response: Response) => void;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(() => new Promise<Response>(resolve => { respond = resolve; }));
    const pending = importVariableList('festo-1', VARIABLES);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));

    if (change === 'gateway change') {
      setServerUrl('http://other-gateway.test:5100');
      // Returning to the original address must still reject the old connection's reply.
      setServerUrl(GATEWAY);
    } else disconnectFromServer();
    setActiveInterface('new-interface');
    const before = getConnectSnapshot();
    respond(json(IMPORT_RESULT));

    await expect(pending).resolves.toEqual({ count: 0, warnings: [] });
    expect(getConnectSnapshot()).toBe(before);
  });

  it('drops a stale error without clearing the current discovery', async () => {
    let respond!: (response: Response) => void;
    let respondCurrent!: (response: Response) => void;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise<Response>(resolve => { respond = resolve; }));
    const pending = importVariableList('old-interface', VARIABLES);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    setServerUrl('http://other-gateway.test:5100');
    fetch.mockImplementationOnce(() => new Promise<Response>(resolve => { respondCurrent = resolve; }));
    const current = importVariableList('new-interface', VARIABLES);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    const before = getConnectSnapshot();
    respond(json({ error: 'Old gateway failed.' }, 500));

    await expect(pending).resolves.toEqual({ count: 0, warnings: [] });
    expect(getConnectSnapshot()).toBe(before);
    expect(getConnectSnapshot().discoveryLoading).toBe(true);
    respondCurrent(json({ signals: [], warnings: [] }));
    await current;
  });
});
