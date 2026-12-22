// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2508 F2: "Connect this tab" for a page CONNECT has not paired yet. An https page refused with
 * `403 origin-not-allowed` gets Connect this tab as its one main button; the click shows the browser's AI consent
 * inline (the constants of AiBridgeGate, the store's consent version); Allow records the consent, switches AI control
 * on ONCE (the tab does it, commands-mcp 8) and waits, bounded, for CONNECT's tray answer. A connected /webviewer
 * channel also proves pairing, even while setup-status refuses the origin. Without that channel evidence:
 * an aborted read, a network error, a 429 and a 500 keep the wait going (gate finding 1). The bridge's own tokens end
 * it early (`pairing-denied`, `bridge-disabled`, gate finding 6), a licence refusal ends it on the registration row,
 * and a card closed during the wait changes nothing.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { AiSetupFlow } from '../src/core/hmi/AiSetupChecklist';
import { AI_CONSENT_SAFETY, AI_CONSENT_SCOPE } from '../src/core/hmi/AiBridgeGate';
import { abandonAiSetupRequest, connectTab, PAIRING_POLL_TRIES } from '../src/core/hmi/ai-setup-controller';
import { AI_BRIDGE_CONSENT_VERSION, grantAiBridgeConsent, hasAiBridgeConsent, revokeAiBridgeConsent } from '../src/core/hmi/ai-consent-store';

type Answer = (init?: RequestInit) => Response | Promise<Response>;

const env = vi.hoisted(() => ({
  /** Answers of the status reads, in order; the last one repeats. */
  answers: [] as Answer[],
  reads: 0,
}));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function statusBody() {
  return {
    version: 1,
    items: {
      promptWindow: 'on', localAgents: 'on', mcp: 'on',
      claude: { cli: 'found', login: 'yes', registered: 'unknown', toolsApproved: 'unknown' },
      codex: { cli: 'missing', login: 'unknown', registered: 'unknown' },
    },
    mcpUrl: 'http://localhost:5100/mcp', consentVersion: AI_BRIDGE_CONSENT_VERSION, canPrompt: true,
  };
}

const refused: Answer = () => json({ error: 'origin-not-allowed' }, 403);
const paired: Answer = () => json(statusBody());

vi.mock('../src/core/hmi/connect-state', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/core/hmi/connect-state')>();
  return { ...original, getConnectSnapshot: () => ({ ...original.getConnectSnapshot(), serverUrl: 'http://localhost:5100' }) };
});

vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/ai/setup-status' || path === '/ai/setup/recheck') {
      const answer = env.answers[Math.min(env.reads, env.answers.length - 1)] ?? refused;
      env.reads++;
      return answer(init);
    }
    return json({}, 404);
  }),
}));

/** A sleep the test releases by hand, so the bridge's state can change between two reads. */
function manualSleep() {
  const waiting: (() => void)[] = [];
  return {
    sleep: () => new Promise<void>((resolve) => { waiting.push(resolve); }),
    async tick() {
      await waitFor(() => expect(waiting.length).toBeGreaterThan(0));
      await act(async () => { waiting.shift()!(); });
    },
    pending: () => waiting.length,
  };
}

interface FlowProps {
  protocol?: string;
  aiControl?: boolean;
  channelFailure?: string | null;
  channelConnected?: boolean;
  onChecked?: () => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  armTimeout?: (abort: () => void, ms: number) => () => void;
}

function renderFlow(initial: FlowProps = {}) {
  const bridge = { setEnabled: vi.fn(), reconnect: vi.fn() };
  const element = (props: FlowProps) => (
    <ThemeProvider theme={rvDarkTheme}>
      <AiSetupFlow backend="claude" bridge={bridge} protocol={props.protocol ?? 'https:'}
        aiControl={props.aiControl ?? false} channelFailure={props.channelFailure ?? null}
        channelConnected={props.channelConnected ?? false} onChecked={props.onChecked}
        sleep={props.sleep ?? (() => Promise.resolve())} armTimeout={props.armTimeout ?? (() => () => {})} />
    </ThemeProvider>
  );
  let current = initial;
  const view = render(element(current));
  return {
    bridge,
    view,
    rerender: (next: FlowProps) => { current = { ...current, ...next }; view.rerender(element(current)); },
  };
}

const connectButton = () => screen.findByRole('button', { name: 'Connect this tab' });
const pairingRow = () => document.querySelector('[data-rv-ai-setup-row="pairing"]');
const rowIds = () => [...document.querySelectorAll('[data-rv-ai-setup-row]')].map((row) => row.getAttribute('data-rv-ai-setup-row'));

async function allowConsent() {
  fireEvent.click(await connectButton());
  fireEvent.click(await screen.findByRole('button', { name: 'Allow and connect' }));
}

beforeEach(() => {
  env.answers = [refused];
  env.reads = 0;
  revokeAiBridgeConsent();
  abandonAiSetupRequest();
});

afterEach(() => {
  cleanup();
  revokeAiBridgeConsent();
});

describe('Connect this tab (plan-2508 F2)', () => {
  it('a connected channel ends the wait despite refused setup reads and re-checks once', async () => {
    const clock = manualSleep();
    const onChecked = vi.fn(async () => {});
    const { rerender } = renderFlow({ sleep: clock.sleep, onChecked });
    await allowConsent();
    await waitFor(() => expect(clock.pending()).toBe(1));
    onChecked.mockClear();
    const readsBefore = env.reads;
    rerender({ aiControl: true, channelConnected: true, channelFailure: 'pairing-denied' });
    expect(pairingRow()).toBeNull();
    await clock.tick();
    await waitFor(() => expect(onChecked).toHaveBeenCalledTimes(1));
    expect(env.reads).toBe(readsBefore + 1);
    expect(clock.pending()).toBe(0);
    expect(screen.queryByText('CONNECT did not answer in time')).toBeNull();
    expect(screen.getByRole('button', { name: 'Check again' })).not.toBeDisabled();
  });

  it('an unpaired https page gets Connect this tab as the main button, not Enable AI', async () => {
    renderFlow();
    expect(await connectButton()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enable AI' })).toBeNull();
    expect(pairingRow()).toHaveAttribute('data-rv-ai-setup-state', 'missing');
    expect(screen.getByText('This page is not connected to CONNECT yet')).toBeInTheDocument();
  });

  it('the click shows the AI consent inline with the exact lines of the gate; Cancel changes nothing', async () => {
    const { bridge } = renderFlow();
    fireEvent.click(await connectButton());

    const consent = document.querySelector('[data-rv-ai-setup="consent"]')!;
    expect(consent).not.toBeNull();
    const scope = [...consent.querySelectorAll('[data-rv-ai-setup="consent-scope"]')].map((line) => line.textContent);
    expect(scope).toEqual(AI_CONSENT_SCOPE.map(([label, text]) => `${label} — ${text}`));
    expect(consent.querySelector('[data-rv-ai-setup="consent-safety"]')?.textContent).toBe(AI_CONSENT_SAFETY);
    expect(consent.textContent).toContain(`scope ${AI_BRIDGE_CONSENT_VERSION}`);
    expect(document.querySelector('[data-rv-ai-setup="checklist"]')).toBeNull(); // the block replaces the rows

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await connectButton()).toBeInTheDocument();
    expect(bridge.setEnabled).not.toHaveBeenCalled();
    expect(hasAiBridgeConsent()).toBe(false);
  });

  it('a page that already has the consent skips the block', async () => {
    grantAiBridgeConsent();
    const clock = manualSleep();
    const { bridge } = renderFlow({ sleep: clock.sleep });
    fireEvent.click(await connectButton());

    expect(document.querySelector('[data-rv-ai-setup="consent"]')).toBeNull();
    expect(bridge.setEnabled).toHaveBeenCalledWith(true);
  });

  it('Allow grants the consent, switches AI control on once, says "Confirm in the CONNECT tray…", then turns to the normal rows on a 200', async () => {
    const clock = manualSleep();
    const { bridge, rerender } = renderFlow({ sleep: clock.sleep });
    await allowConsent();

    expect(hasAiBridgeConsent()).toBe(true);
    expect(bridge.setEnabled).toHaveBeenCalledTimes(1);
    expect(bridge.setEnabled).toHaveBeenCalledWith(true);
    rerender({ aiControl: true }); // the bridge reports AI control on
    expect(await screen.findByText('Confirm in the CONNECT tray…')).toBeInTheDocument();
    expect(pairingRow()).toHaveAttribute('data-rv-ai-setup-state', 'checking');

    await clock.tick(); // read 1: still waiting for the tray
    await waitFor(() => expect(clock.pending()).toBe(1)); // read 1 done, the wait sleeps again
    env.answers = [paired];
    await clock.tick(); // read 2: CONNECT allowed the page

    await waitFor(() => expect(pairingRow()).toBeNull());
    expect(rowIds()).toContain('mcp');
    expect(screen.queryByText('Confirm in the CONNECT tray…')).toBeNull();
    expect(bridge.setEnabled).toHaveBeenCalledTimes(1);
  });

  it(`${PAIRING_POLL_TRIES} refused reads end in the timeout sentence; AI control stays as set`, async () => {
    const { bridge } = renderFlow();
    await allowConsent();

    expect(await screen.findByText('CONNECT did not answer in time')).toBeInTheDocument();
    expect(env.reads).toBe(1 + PAIRING_POLL_TRIES); // the first read on open + the bounded wait
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(bridge.setEnabled).toHaveBeenCalledTimes(1);
  });

  it('an aborted read, a network error, a 429 and a 500 are not success: the wait goes on to a later 200', async () => {
    const aborted: Answer = (init) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const fail = () => reject(new DOMException('Aborted', 'AbortError'));
      if (signal?.aborted) fail(); else signal?.addEventListener('abort', fail, { once: true });
    });
    const networkError: Answer = () => { throw new TypeError('Failed to fetch'); };
    const busy: Answer = () => json({ error: 'busy' }, 429);
    const serverError: Answer = () => json({}, 500);
    env.answers = [refused, aborted, networkError, busy, serverError, refused, paired];
    let reads = 0;
    // The per-read timeout fires at once for the aborted read only.
    const armTimeout = (abort: () => void) => { if (++reads === 1) queueMicrotask(abort); return () => {}; };
    const clock = manualSleep();
    renderFlow({ sleep: clock.sleep, armTimeout });
    await allowConsent();

    for (let i = 0; i < 5; i++) {
      await clock.tick();
      expect(pairingRow()).toHaveAttribute('data-rv-ai-setup-state', 'checking');
    }
    await clock.tick();
    await waitFor(() => expect(pairingRow()).toBeNull());
    expect(env.reads).toBe(7);
  });

  it('the bridge failure pairing-denied ends the wait with the denied sentence', async () => {
    const clock = manualSleep();
    const { rerender } = renderFlow({ sleep: clock.sleep });
    await allowConsent();
    rerender({ aiControl: true, channelFailure: 'pairing-pending' });
    await clock.tick();
    await waitFor(() => expect(clock.pending()).toBe(1)); // read 1 done, the wait sleeps again
    rerender({ channelFailure: 'pairing-denied' });
    await clock.tick();

    expect(await screen.findByText('CONNECT did not allow this page')).toBeInTheDocument();
    expect(screen.getByText(/Pages allowed to use AI control \(AI Bridge origins in older versions\)/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('a licence refusal ends the wait on the registration row', async () => {
    const clock = manualSleep();
    renderFlow({ sleep: clock.sleep });
    await allowConsent();
    env.answers = [() => json({ code: 'LICENSE_REQUIRED', url: 'http://localhost:5100/' }, 403)];
    await clock.tick();

    expect(await screen.findByText('CONNECT is not registered')).toBeInTheDocument();
    expect(pairingRow()).toBeNull();
    const readsAtEnd = env.reads;
    expect(clock.pending()).toBe(0); // no further read is scheduled
    expect(env.reads).toBe(readsAtEnd);
  });

  it('MCP server off (bridge-disabled) ends the wait at once on the MCP row, without a tray sentence', async () => {
    const clock = manualSleep();
    const { rerender } = renderFlow({ sleep: clock.sleep });
    await allowConsent();
    const readsBefore = env.reads;
    rerender({ aiControl: true, channelFailure: 'bridge-disabled' });
    await clock.tick();

    await waitFor(() => expect(document.querySelector('[data-rv-ai-setup-row="mcp"]'))
      .toHaveAttribute('data-rv-ai-setup-state', 'missing'));
    expect(env.reads).toBe(readsBefore); // ended before the next read
    expect(screen.queryByText('Confirm in the CONNECT tray…')).toBeNull();
    expect(screen.getByText('The MCP server in CONNECT is off')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Connect this tab' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('closing the card during the wait changes nothing; a late answer grants nothing', async () => {
    const clock = manualSleep();
    const { bridge, view } = renderFlow({ sleep: clock.sleep });
    await allowConsent();
    await waitFor(() => expect(clock.pending()).toBe(1));
    const readsBefore = env.reads;
    revokeAiBridgeConsent(); // to see that nothing records it again

    view.unmount();
    env.answers = [paired];
    await clock.tick();

    expect(env.reads).toBe(readsBefore); // the wait stopped before its next read
    expect(hasAiBridgeConsent()).toBe(false);
    expect(bridge.setEnabled).toHaveBeenCalledTimes(1);
  });

  it('an http page gets no Connect this tab button', async () => {
    renderFlow({ protocol: 'http:' });
    await screen.findByText(/^CONNECT pairs https pages only\./);
    expect(screen.queryByRole('button', { name: 'Connect this tab' })).toBeNull();
  });

  it('a timeout while the bridge still says pairing-pending shows the timeout sentence and Try again (review finding 1)', async () => {
    const { rerender } = renderFlow();
    await allowConsent();
    rerender({ aiControl: true, channelFailure: 'pairing-pending' }); // the bridge's token outlives the wait

    expect(await screen.findByText('CONNECT did not answer in time')).toBeInTheDocument();
    expect(screen.queryByText('Confirm in the CONNECT tray…')).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).not.toBeDisabled();
  });
});

describe('two setup hosts at once (review finding 3)', () => {
  function host(sleep: (ms: number) => Promise<void>) {
    const bridge = { setEnabled: vi.fn(), reconnect: vi.fn() };
    const view = render(
      <ThemeProvider theme={rvDarkTheme}>
        <AiSetupFlow backend="claude" bridge={bridge} protocol="https:" aiControl={false} channelFailure={null}
          channelConnected={false} sleep={sleep} armTimeout={() => () => {}} />
      </ThemeProvider>,
    );
    return { bridge, view, q: within(view.container) };
  }

  it('closing an unrelated host during the pairing leaves the other one waiting, and it completes', async () => {
    const clock = manualSleep();
    const a = host(clock.sleep);
    const b = host(() => Promise.resolve());
    await waitFor(() => expect(b.q.getByRole('button', { name: 'Connect this tab' })).toBeInTheDocument());
    fireEvent.click(await a.q.findByRole('button', { name: 'Connect this tab' }));
    fireEvent.click(await a.q.findByRole('button', { name: 'Allow and connect' }));
    await waitFor(() => expect(clock.pending()).toBe(1));

    b.view.unmount(); // the other window closes: it must not abandon A's request
    env.answers = [paired];
    await clock.tick();

    await waitFor(() => expect(a.view.container.querySelector('[data-rv-ai-setup-row="pairing"]')).toBeNull());
    expect(a.q.queryByText('Confirm in the CONNECT tray…')).toBeNull();
    expect(a.q.getByRole('button', { name: 'Check again' })).not.toBeDisabled();
  });

  it('a host whose pairing another host superseded is not left busy', async () => {
    grantAiBridgeConsent();
    const clockA = manualSleep();
    const clockB = manualSleep();
    const a = host(clockA.sleep);
    const b = host(clockB.sleep);
    fireEvent.click(await a.q.findByRole('button', { name: 'Connect this tab' }));
    await waitFor(() => expect(clockA.pending()).toBe(1));
    fireEvent.click(await b.q.findByRole('button', { name: 'Connect this tab' })); // the newer request
    await waitFor(() => expect(clockB.pending()).toBe(1));

    await clockA.tick(); // A's wait wakes up superseded: stale

    await waitFor(() => expect(a.q.getByRole('button', { name: 'Connect this tab' })).not.toBeDisabled());
    expect(a.q.getByRole('button', { name: 'Check again' })).not.toBeDisabled();
    expect(a.q.queryByText('Confirm in the CONNECT tray…')).toBeNull();
    expect(b.q.getByText('Confirm in the CONNECT tray…')).toBeInTheDocument(); // B still waits
  });
});

describe('connectTab (plan-2508 F2, controller)', () => {
  const base = {
    consentConfirmed: true,
    fetchStatus: async () => ({ kind: 'refused', error: 'origin-not-allowed' }) as const,
    sleep: () => Promise.resolve(),
    armTimeout: () => () => {},
    alive: () => true,
    bridgeFailure: () => null,
    hasConsent: () => false,
    grantConsent: vi.fn(),
    protocol: () => 'https:',
  };

  it('refuses a non-https page and a missing bridge without changing anything', async () => {
    const bridge = { setEnabled: vi.fn() };
    expect((await connectTab({ ...base, bridge, protocol: () => 'http:' })).kind).toBe('not-possible');
    expect((await connectTab({ ...base, bridge: null })).kind).toBe('not-possible');
    expect(bridge.setEnabled).not.toHaveBeenCalled();
  });

  it('without a confirmed consent nothing is switched on', async () => {
    const bridge = { setEnabled: vi.fn() };
    const grantConsent = vi.fn();
    expect((await connectTab({ ...base, bridge, consentConfirmed: false, grantConsent })).kind).toBe('consent-required');
    expect(bridge.setEnabled).not.toHaveBeenCalled();
    expect(grantConsent).not.toHaveBeenCalled();
  });

  it('a newer request makes the older one stale', async () => {
    let release: () => void = () => {};
    const first = connectTab({ ...base, bridge: { setEnabled: vi.fn() },
      sleep: () => new Promise<void>((resolve) => { release = resolve; }) });
    const second = connectTab({ ...base, bridge: { setEnabled: vi.fn() }, tries: 1 });
    release();
    expect((await first).kind).toBe('stale');
    expect((await second).kind).toBe('timeout');
  });

  const okResult = { kind: 'ok', status: statusBody() } as unknown as Awaited<ReturnType<Parameters<typeof connectTab>[0]['fetchStatus']>>;

  it('connection during the last refused read wins over timeout', async () => {
    let connected = false;
    const fetchStatus = vi.fn(async () => {
      connected = true;
      return { kind: 'refused', error: 'origin-not-allowed' } as const;
    });
    const result = await connectTab({ ...base, bridge: { setEnabled: vi.fn() }, tries: 1,
      channelConnected: () => connected, fetchStatus });
    expect(result.kind).toBe('paired');
    expect(fetchStatus).toHaveBeenCalledTimes(1);
  });

  it('reads go to the gateway captured at the start; a gateway switch during the sleep ends it stale (review finding 2)', async () => {
    let gateway = 'http://a:5100';
    let release: () => void = () => {};
    const fetchStatus = vi.fn(async () => okResult);
    const pending = connectTab({ ...base, bridge: { setEnabled: vi.fn() }, gatewayUrl: () => gateway, fetchStatus,
      sleep: () => new Promise<void>((resolve) => { release = resolve; }) });
    gateway = 'http://b:5100';
    release();
    expect((await pending).kind).toBe('stale');
    expect(fetchStatus).not.toHaveBeenCalled();
  });

  it('a gateway switch during an unresolved read: a 200 of the previous gateway is not paired (review finding 2)', async () => {
    let gateway = 'http://a:5100';
    let answer: (result: typeof okResult) => void = () => {};
    const fetchStatus = vi.fn((_signal: AbortSignal, _gateway: string) =>
      new Promise<typeof okResult>((resolve) => { answer = resolve; }));
    const pending = connectTab({ ...base, bridge: { setEnabled: vi.fn() }, gatewayUrl: () => gateway, fetchStatus });
    await vi.waitFor(() => expect(fetchStatus).toHaveBeenCalledTimes(1));
    expect(fetchStatus.mock.calls[0][1]).toBe('http://a:5100');
    gateway = 'http://b:5100';
    answer(okResult);
    expect((await pending).kind).toBe('stale');
    expect(fetchStatus).toHaveBeenCalledTimes(1);
  });
});
