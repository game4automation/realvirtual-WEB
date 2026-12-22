// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { RVViewer } from '../src/core/rv-viewer';
import { ConnectResponseTimePanel, LoopProbeResult } from '../src/core/hmi/connect-response-time-panel';
import type { LoopProbeStatus } from '../src/core/hmi/connect-loop-probe';
import { _resetConnectStore, connectToServer, setServerUrl } from '../src/core/hmi/connect-store';
import { rvDarkTheme } from '../src/core/hmi/theme';

const viewer = { modes: { activeMode: 'hmi' } } as unknown as RVViewer;
const idle: LoopProbeStatus = { state: 'idle', reason: null, outSignal: 'Probe_Out', inSignal: 'Probe_In',
  requested: 200, completed: 0, samples: 0, timeouts: 0, meanMs: null, minMs: null, maxMs: null, p95Ms: null };
let status: LoopProbeStatus;
let postArgs: unknown[];
let startError: string | null;
let counter = 0;

beforeEach(() => {
  _resetConnectStore(); setServerUrl(`http://response-${++counter}.test:5100`);
  status = { ...idle }; postArgs = []; startError = null;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith('/diagnose/loop-probe')) {
      if (init?.method === 'POST') {
        postArgs.push(JSON.parse(String(init.body)));
        if (startError) return new Response(JSON.stringify({ message: startError }), { status: 400 });
        status = { ...idle, state: 'running' };
      }
      return Response.json(status, { status: init?.method === 'POST' ? 202 : 200 });
    }
    return Response.json(url.endsWith('/health') ? { status: 'ok', version: '6.7.6', build: 1 }
      : url.endsWith('/signals') ? { types: { Probe_Out: 'PLCOutputBool', Probe_In: 'PLCInputBool', OtherFloat: 'PLCOutputFloat' } }
      : url.endsWith('/interface-types') ? { types: [] } : []);
  }));
});
afterEach(() => { cleanup(); _resetConnectStore(); vi.unstubAllGlobals(); });
const mount = () => render(<ThemeProvider theme={rvDarkTheme}><ConnectResponseTimePanel viewer={viewer} /></ThemeProvider>);
async function selectPair() {
  await screen.findByRole('option', { name: 'Probe_Out' });
  fireEvent.change(screen.getByLabelText('Output signal'), { target: { value: 'Probe_Out' } });
  fireEvent.change(screen.getByLabelText('Input signal'), { target: { value: 'Probe_In' } });
}

describe('Response time section', () => {
  it('shows the command refusal when disconnected', async () => {
    mount();
    await screen.findByText('Not connected to a CONNECT gateway.');
    expect((screen.getByRole('button', { name: 'Measure' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('filters Boolean signals by PLC direction and dispatches the run with defaults', async () => {
    await connectToServer(); mount(); await selectPair();
    expect(within(screen.getByLabelText('Output signal')).queryByRole('option', { name: 'Probe_In' })).toBeNull();
    expect(screen.queryByRole('option', { name: 'OtherFloat' })).toBeNull();
    const button = screen.getByRole('button', { name: 'Measure' }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    fireEvent.click(button);
    await waitFor(() => expect(postArgs).toEqual([{ outSignal: 'Probe_Out', inSignal: 'Probe_In', samples: 200, pauseMs: 100, timeoutMs: 2000 }]));
    expect(await screen.findByText('0 / 200')).toBeTruthy();
    expect(button.disabled).toBe(true);
  });

  it('keeps numeric validation in the command and shows a server refusal', async () => {
    await connectToServer(); mount(); await selectPair();
    fireEvent.change(screen.getByLabelText('Samples'), { target: { value: '9' } });
    expect(await screen.findByText('Samples must be an integer between 10 and 5000.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Samples'), { target: { value: '200' } });
    startError = 'Release the force before measuring.';
    const button = screen.getByRole('button', { name: 'Measure' }) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false)); fireEvent.click(button);
    expect(await screen.findByText(startError)).toBeTruthy();
  });

  it('polls progress and replaces it with the completed result', async () => {
    status = { ...idle, state: 'running', completed: 137, samples: 137 };
    await connectToServer(); mount();
    expect(await screen.findByText('137 / 200')).toBeTruthy();
    await act(async () => { status = { ...status, state: 'done', completed: 200, samples: 200, meanMs: 28.4, minMs: 14.1, maxMs: 61, p95Ms: 44.2, performance: 'High' }; });
    expect(await screen.findByText('28.4 ms')).toBeTruthy();
    expect(screen.getByText('200 samples, 0 timeouts, performance High')).toBeTruthy();
  });

  it('explains missing answers and shows unavailable statistics without inventing zeroes', () => {
    render(<LoopProbeResult status={{ ...idle, state: 'aborted', reason: 'no answer', completed: 1, timeouts: 1 }} />);
    expect(screen.getByRole('alert').textContent).toContain('No answer on Probe_In. Is the model loaded and does a component write this signal?');
    expect(screen.getAllByText('—')).toHaveLength(4);
  });
});
