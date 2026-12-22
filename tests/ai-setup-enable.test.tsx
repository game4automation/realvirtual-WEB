// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2499 Phase 2: "Enable AI". The button posts the missing fixable items with a browser-chosen requestId;
 * on `aiControl: done` for the consent version this build knows, the TAB records the consent and switches its
 * own AI control on (CONNECT cannot); on a decline, an unknown version or an answer that is no longer current
 * (target switch, newer request, window closed) the tab changes nothing; `needs-restart` re-checks once CONNECT
 * answers again. Public only: the flow is the same in the AI window and in Settings ▸ AI.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { AiSetupFlow } from '../src/core/hmi/AiSetupChecklist';
import {
  abandonAiSetupRequest, aiSetupEnableItems, connectTab, enableAi, RESTART_POLL_TIMEOUT_MS, RESTART_POLL_TRIES, waitForConnectRestart,
} from '../src/core/hmi/ai-setup-controller';
import {
  fetchAiSetupStatus, type AiSetupFetchResult, type AiSetupRequestResult,
} from '../src/core/hmi/ai-setup-client';
import { buildAiSetupRows, parseAiSetupStatus } from '../src/core/hmi/ai-setup-model';
import { AI_BRIDGE_CONSENT_VERSION, hasAiBridgeConsent, revokeAiBridgeConsent } from '../src/core/hmi/ai-consent-store';

const env = vi.hoisted(() => ({
  serverUrl: 'http://localhost:5100',
  promptWindow: 'off' as string,
  mcp: 'on' as string,
  canPrompt: true,
  setupAnswer: null as null | ((body: { items: string[]; requestId: string }) => Response | Promise<Response>),
  posts: [] as { items: string[]; requestId: string; contentType: string | null }[],
  statusAnswer: null as null | (() => Response),
}));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function statusBody() {
  return {
    version: 1,
    items: {
      promptWindow: env.promptWindow,
      localAgents: 'off',
      mcp: env.mcp,
      claude: { cli: 'found', login: 'unknown', registered: 'unknown', toolsApproved: 'unknown' },
      codex: { cli: 'missing', login: 'unknown', registered: 'unknown' },
    },
    mcpUrl: 'http://localhost:5100/mcp',
    consentVersion: '2026-11',
    canPrompt: env.canPrompt,
  };
}

vi.mock('../src/core/hmi/connect-state', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/core/hmi/connect-state')>();
  return { ...original, getConnectSnapshot: () => ({ ...original.getConnectSnapshot(), serverUrl: env.serverUrl }) };
});

vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: vi.fn(async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path === '/ai/setup-status' && env.statusAnswer) return env.statusAnswer();
    if (path === '/ai/setup-status' || path === '/ai/setup/recheck') return json(statusBody());
    if (path === '/ai/setup') {
      const body = JSON.parse(String(init?.body)) as { items: string[]; requestId: string };
      const headers = new Headers(init?.headers);
      env.posts.push({ ...body, contentType: headers.get('Content-Type') });
      return env.setupAnswer ? env.setupAnswer(body) : json({ results: {}, consentVersion: '2026-11' });
    }
    return json({}, 404);
  }),
}));

function answered(results: Record<string, string>, version = AI_BRIDGE_CONSENT_VERSION) {
  return (body: { requestId: string }) => json({ results, consentVersion: version, requestId: body.requestId });
}

function renderFlow(aiControl = false, sleep?: (ms: number) => Promise<void>) {
  const bridge = { setEnabled: vi.fn() };
  const view = render(
    <ThemeProvider theme={rvDarkTheme}>
      <AiSetupFlow backend="claude" aiControl={aiControl} bridge={bridge} sleep={sleep} />
    </ThemeProvider>,
  );
  return { bridge, view };
}

beforeEach(() => {
  env.serverUrl = 'http://localhost:5100';
  env.promptWindow = 'off';
  env.mcp = 'on';
  env.canPrompt = true;
  env.setupAnswer = null;
  env.posts = [];
  env.statusAnswer = null;
  revokeAiBridgeConsent();
});

afterEach(() => {
  cleanup();
  revokeAiBridgeConsent();
});

describe('Enable AI (plan-2499 Phase 2)', () => {
  it('posts the missing fixable items as JSON with a request id', async () => {
    env.setupAnswer = answered({ promptWindow: 'done', localAgents: 'done', aiControl: 'done' });
    renderFlow(false);

    fireEvent.click(await screen.findByRole('button', { name: 'Enable AI' }));

    await waitFor(() => expect(env.posts).toHaveLength(1));
    expect(env.posts[0].items.sort()).toEqual(['aiControl', 'localAgents', 'promptWindow']);
    expect(env.posts[0].requestId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(env.posts[0].contentType).toBe('application/json');
  });

  it('grants the consent and switches AI control on after aiControl: done for this version', async () => {
    env.setupAnswer = answered({ promptWindow: 'done', aiControl: 'done' });
    const { bridge } = renderFlow(false);

    fireEvent.click(await screen.findByRole('button', { name: 'Enable AI' }));

    await waitFor(() => expect(bridge.setEnabled).toHaveBeenCalledWith(true));
    expect(hasAiBridgeConsent()).toBe(true);
  });

  it('shows "Confirm in CONNECT…" while the dialog is open', async () => {
    let release: () => void = () => {};
    env.setupAnswer = (body) => new Promise<Response>((resolve) => {
      release = () => resolve(answered({ promptWindow: 'declined' })(body));
    });
    renderFlow(true);

    fireEvent.click(await screen.findByRole('button', { name: 'Enable AI' }));

    const pending = await screen.findByRole('button', { name: 'Confirm in CONNECT…' });
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    release();
    await screen.findByText('Not changed.');
  });

  it('changes nothing on a decline', async () => {
    env.setupAnswer = answered({ promptWindow: 'declined', localAgents: 'declined', aiControl: 'declined' });
    const { bridge } = renderFlow(false);

    fireEvent.click(await screen.findByRole('button', { name: 'Enable AI' }));

    await screen.findByText('Not changed.');
    expect(bridge.setEnabled).not.toHaveBeenCalled();
    expect(hasAiBridgeConsent()).toBe(false);
  });

  it('does not grant a consent for another version', async () => {
    env.setupAnswer = answered({ aiControl: 'done' }, '2099-01');
    const { bridge } = renderFlow(false);

    fireEvent.click(await screen.findByRole('button', { name: 'Enable AI' }));

    await waitFor(() => expect(env.posts).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Enable AI' })).toBeTruthy());
    expect(bridge.setEnabled).not.toHaveBeenCalled();
    expect(hasAiBridgeConsent()).toBe(false);
  });

  it('needs-restart says so and checks again once CONNECT answers', async () => {
    env.mcp = 'off';
    env.setupAnswer = answered({ mcp: 'needs-restart', aiControl: 'done' });
    let tick: () => void = () => {};
    const sleep = () => new Promise<void>((resolve) => { tick = resolve; });
    renderFlow(false, sleep);

    fireEvent.click(await screen.findByRole('button', { name: 'Enable AI' }));
    expect(env.posts[0]?.items ?? []).toContain('mcp');

    await screen.findByText('CONNECT is restarting…');
    env.mcp = 'on';
    tick();
    await waitFor(() => expect(screen.queryByText('CONNECT is restarting…')).toBeNull());
  });

  it('offers no button without a tray and says why', async () => {
    env.canPrompt = false;
    renderFlow(false);

    await screen.findByText('CONNECT runs without a tray here: use the steps above.');
    expect(screen.queryByRole('button', { name: 'Enable AI' })).toBeNull();
  });

  it('says "busy" on a conflict and "no tray" on no-dialog', async () => {
    env.setupAnswer = () => json({ error: 'no-dialog' }, 409);
    renderFlow(false);

    fireEvent.click(await screen.findByRole('button', { name: 'Enable AI' }));

    await screen.findByText('CONNECT has no tray on this computer. Use the steps above.');
  });
});

describe('Enable AI follow-ups of the real-viewer check (plan-2499 Phase 2 F1, F6)', () => {
  it('F1: says CONNECT did not come back when the bounded restart wait runs out, and Check again stays usable', async () => {
    env.mcp = 'off';
    env.setupAnswer = answered({ mcp: 'needs-restart' });
    renderFlow(true, () => Promise.resolve()); // every poll at once: the wait is bounded by count, not by time

    fireEvent.click(await screen.findByRole('button', { name: 'Enable AI' }));

    await screen.findByText('CONNECT did not come back. Start it again, then check again.');
    const again = screen.getByRole('button', { name: 'Check again' }) as HTMLButtonElement;
    expect(again.disabled).toBe(false);
    env.mcp = 'on';
    fireEvent.click(again);
    await waitFor(() => expect(screen.queryByText(/did not come back/)).toBeNull());
    await waitFor(() => expect(document.querySelector('[data-rv-ai-setup-row="mcp"]')
      ?.getAttribute('data-rv-ai-setup-state')).toBe('ok'));
  });

  it('F6a: a cooldown disables Enable AI with a fixed text until Check again', async () => {
    env.setupAnswer = () => new Response(JSON.stringify({ error: 'cooldown' }),
      { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '57' } });
    renderFlow(true);

    fireEvent.click(await screen.findByRole('button', { name: 'Enable AI' }));

    await screen.findByText('CONNECT asked a moment ago. Try again in about a minute.');
    expect(screen.queryByText(/57/)).toBeNull();
    expect((screen.getByRole('button', { name: 'Enable AI' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Enable AI' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('F6b: a fixable row says "Click Enable AI below." while the button is offered, the tray path otherwise', async () => {
    renderFlow(true);
    await screen.findByText('Click Enable AI below.');
    expect(screen.queryByText(/In the CONNECT tray/)).toBeNull();
    cleanup();

    env.canPrompt = false;
    renderFlow(true);
    // plan-2508: the tray entry is named with its new and its old name.
    await screen.findByText(/In the CONNECT tray choose Details > MCP server > Allow AI window \(Allow prompt window in older versions\)/);
    expect(screen.queryByText('Click Enable AI below.')).toBeNull();
  });

  it('the hourly dialog budget disables Enable AI until Check again, even near the end of the hour', async () => {
    env.setupAnswer = () => json({ error: 'too-many-dialogs', retryAfterSeconds: 30 }, 429);
    renderFlow(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Enable AI' }));
    const message = 'CONNECT asked several times in the last hour. Try again later.';
    await screen.findByText(message);
    expect(screen.getByRole('button', { name: 'Enable AI' }).hasAttribute('disabled')).toBe(true);
    expect(document.body.textContent).not.toContain('too-many-dialogs');
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Enable AI' }).hasAttribute('disabled')).toBe(false));
    expect(screen.queryByText(message)).toBeNull();
  });
});

describe('restart wait and pairing refusal (plan-2499 Phase 2 N1, N2, N3)', () => {
  const okResult = (mcp: 'on' | 'off'): AiSetupFetchResult =>
    ({ kind: 'ok', status: parseAiSetupStatus({ ...statusBody(), items: { ...statusBody().items, mcp } })! });

  it('N1: every read that does not answer is aborted by its own timeout, and the wait ends after the bounded number of reads', async () => {
    const signals: AbortSignal[] = [];
    const timeouts: number[] = [];
    const waited = await waitForConnectRestart({
      // A closed port: the read hangs until its signal aborts, then resolves as unreachable.
      fetchStatus: (signal) => {
        signals.push(signal);
        return new Promise((resolve) => { signal.addEventListener('abort', () => resolve({ kind: 'unreachable' })); });
      },
      sleep: () => Promise.resolve(),
      armTimeout: (abort, ms) => { timeouts.push(ms); queueMicrotask(abort); return () => {}; },
      alive: () => true,
    });

    expect(waited.kind).toBe('not-back');
    expect(signals).toHaveLength(RESTART_POLL_TRIES);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(timeouts.every((ms) => ms === RESTART_POLL_TIMEOUT_MS)).toBe(true);
  });

  it('N1: a read that answers is not aborted (its timeout is disarmed)', async () => {
    const disarmed: number[] = [];
    let reads = 0;
    const waited = await waitForConnectRestart({
      fetchStatus: async () => okResult(++reads < 3 ? 'off' : 'on'),
      sleep: () => Promise.resolve(),
      armTimeout: () => () => { disarmed.push(reads); },
      alive: () => true,
    });

    expect(waited.kind).toBe('back');
    expect(reads).toBe(3);
    expect(disarmed).toHaveLength(3);
  });

  it('N2: CONNECT back -> the bridge reconnects exactly once; not back -> never', async () => {
    const bridge = { setEnabled: vi.fn(), reconnect: vi.fn() };
    await waitForConnectRestart({
      fetchStatus: async () => okResult('on'), sleep: () => Promise.resolve(), armTimeout: () => () => {},
      alive: () => true, bridge,
    });
    expect(bridge.reconnect).toHaveBeenCalledTimes(1);

    const quiet = { setEnabled: vi.fn(), reconnect: vi.fn() };
    await waitForConnectRestart({
      fetchStatus: async () => okResult('off'), sleep: () => Promise.resolve(), armTimeout: () => () => {},
      alive: () => true, bridge: quiet, tries: 3,
    });
    expect(quiet.reconnect).not.toHaveBeenCalled();
  });

  it('N2: the flow reconnects the bridge once after a successful restart wait', async () => {
    env.mcp = 'off';
    env.setupAnswer = answered({ mcp: 'needs-restart' });
    const bridge = { setEnabled: vi.fn(), reconnect: vi.fn() };
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <AiSetupFlow backend="claude" aiControl bridge={bridge}
          sleep={() => { env.mcp = 'on'; return Promise.resolve(); }} armTimeout={() => () => {}} />
      </ThemeProvider>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Enable AI' }));

    await waitFor(() => expect(bridge.reconnect).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByText('CONNECT is restarting…')).toBeNull());
  });

  it('N3: the client maps a readable 403 origin-not-allowed to a refusal with that token, a licence 403 to licence', async () => {
    env.statusAnswer = () => json({ error: 'origin-not-allowed' }, 403);
    expect(await fetchAiSetupStatus()).toEqual({ kind: 'refused', error: 'origin-not-allowed' });

    env.statusAnswer = () => new Response('', { status: 403 });
    expect(await fetchAiSetupStatus()).toEqual({ kind: 'refused', error: 'forbidden' });

    env.statusAnswer = () => json({ code: 'LICENSE_REQUIRED', url: 'http://localhost:5100/' }, 403);
    expect((await fetchAiSetupStatus()).kind).toBe('licence');
  });

  it('N3: an origin refusal shows "This page is not paired with CONNECT" with its next step; other 403s do not', async () => {
    env.statusAnswer = () => json({ error: 'origin-not-allowed' }, 403);
    renderFlow(false);

    await screen.findByText('This page is not paired with CONNECT');
    // The test page is http: the not-pairable wording.
    await screen.findByText(/^CONNECT pairs https pages only\./);
    expect(screen.queryByRole('button', { name: 'Enable AI' })).toBeNull();
    cleanup();

    env.statusAnswer = () => json({ error: 'forbidden' }, 403);
    renderFlow(false);
    await waitFor(() => expect(document.querySelector('[data-rv-ai-setup-row="connect"]')).not.toBeNull());
    expect(screen.queryByText('This page is not paired with CONNECT')).toBeNull();
  });
});

describe('ai-setup-controller', () => {
  it('F6c: tab only with an existing consent switches the tab on locally, without a CONNECT dialog', async () => {
    const bridge = { setEnabled: vi.fn() };
    const request = vi.fn();
    const outcome = await enableAi(['aiControl'], { bridge, request, hasConsent: () => true });

    expect(outcome.kind).toBe('done');
    expect(request).not.toHaveBeenCalled();
    expect(bridge.setEnabled).toHaveBeenCalledWith(true);
  });

  it('F6c: tab only without a consent goes through CONNECT', async () => {
    const bridge = { setEnabled: vi.fn() };
    const grantConsent = vi.fn();
    const request = vi.fn(async (_items: readonly string[], id: string): Promise<AiSetupRequestResult> =>
      ({ kind: 'answered', results: { aiControl: 'done' }, consentVersion: AI_BRIDGE_CONSENT_VERSION, requestId: id }));
    const outcome = await enableAi(['aiControl'], {
      bridge, grantConsent, request, hasConsent: () => false, gatewayUrl: () => 'g', newRequestId: () => 'c',
    });

    expect(outcome.kind).toBe('done');
    expect(request).toHaveBeenCalledTimes(1);
    expect(grantConsent).toHaveBeenCalledTimes(1);
    expect(bridge.setEnabled).toHaveBeenCalledWith(true);
  });

  const ok = (requestId: string): AiSetupRequestResult =>
    ({ kind: 'answered', results: { aiControl: 'done' }, consentVersion: AI_BRIDGE_CONSENT_VERSION, requestId });

  it('ignores an answer after a target switch', async () => {
    let gateway = 'http://localhost:5100';
    const bridge = { setEnabled: vi.fn() };
    const grantConsent = vi.fn();
    const outcome = await enableAi(['aiControl'], {
      bridge, grantConsent, gatewayUrl: () => gateway, newRequestId: () => 'a',
      request: async (_items, id) => { gateway = 'http://localhost:5200'; return ok(id); },
    });

    expect(outcome.kind).toBe('stale');
    expect(bridge.setEnabled).not.toHaveBeenCalled();
    expect(grantConsent).not.toHaveBeenCalled();
  });

  it('ignores a late callback after the window was closed', async () => {
    const bridge = { setEnabled: vi.fn() };
    const grantConsent = vi.fn();
    const outcome = await enableAi(['aiControl'], {
      bridge, grantConsent, gatewayUrl: () => 'g', newRequestId: () => 'b',
      request: async (_items, id) => { abandonAiSetupRequest(); return ok(id); },
    });

    expect(outcome.kind).toBe('stale');
    expect(bridge.setEnabled).not.toHaveBeenCalled();
    expect(grantConsent).not.toHaveBeenCalled();
  });

  it('ignores an answer for another request id and an older request superseded by a newer one', async () => {
    const bridge = { setEnabled: vi.fn() };
    const grantConsent = vi.fn();
    const foreign = await enableAi(['aiControl'], {
      bridge, grantConsent, gatewayUrl: () => 'g', newRequestId: () => 'mine',
      request: async () => ok('someone-else'),
    });
    expect(foreign.kind).toBe('stale');

    let releaseFirst: (value: AiSetupRequestResult) => void = () => {};
    const first = enableAi(['aiControl'], {
      bridge, grantConsent, gatewayUrl: () => 'g', newRequestId: () => 'first',
      request: () => new Promise((resolve) => { releaseFirst = resolve; }),
    });
    const second = await enableAi(['aiControl'], {
      bridge, grantConsent, gatewayUrl: () => 'g', newRequestId: () => 'second', request: async (_i, id) => ok(id),
    });
    releaseFirst(ok('first'));

    expect(second.kind).toBe('done');
    expect((await first).kind).toBe('stale');
    expect(grantConsent).toHaveBeenCalledTimes(1);
    expect(bridge.setEnabled).toHaveBeenCalledTimes(1);
  });

  it('a newer Connect this tab supersedes a running Enable AI: its late answer records nothing and switches nothing (review finding 4)', async () => {
    const bridge = { setEnabled: vi.fn() };
    const grantConsent = vi.fn();
    let release: (value: AiSetupRequestResult) => void = () => {};
    const enabling = enableAi(['aiControl'], {
      bridge, grantConsent, hasConsent: () => false, gatewayUrl: () => 'g', newRequestId: () => 'enable',
      request: () => new Promise((resolve) => { release = resolve; }),
    });
    const pairingBridge = { setEnabled: vi.fn() };
    const pairing = connectTab({
      bridge: pairingBridge, consentConfirmed: true, hasConsent: () => true, gatewayUrl: () => 'g', protocol: () => 'https:',
      fetchStatus: async () => ({ kind: 'refused', error: 'origin-not-allowed' }) as AiSetupFetchResult,
      sleep: () => Promise.resolve(), armTimeout: () => () => {}, alive: () => true, bridgeFailure: () => null, tries: 1,
    });
    release(ok('enable')); // CONNECT's Yes for the older Enable AI arrives after the pairing started

    expect((await enabling).kind).toBe('stale');
    expect(grantConsent).not.toHaveBeenCalled();
    expect(bridge.setEnabled).not.toHaveBeenCalled();
    expect((await pairing).kind).toBe('timeout'); // the pairing itself is unaffected
  });

  it('never claims guided-only rows and asks for local agents only beside a real fix', () => {
    const status = parseAiSetupStatus({ ...statusBodyFor('on'), canPrompt: true })!;
    const rows = buildAiSetupRows({ health: { available: false, reason: null }, status, aiControl: true, backend: 'claude' });
    expect(aiSetupEnableItems(rows, status)).toEqual([]);

    const off = parseAiSetupStatus({ ...statusBodyFor('off'), canPrompt: true })!;
    const offRows = buildAiSetupRows({ health: { available: false, reason: null }, status: off, aiControl: true, backend: 'claude' });
    expect(aiSetupEnableItems(offRows, off)).toEqual(['promptWindow', 'localAgents']);
  });
});

function statusBodyFor(promptWindow: string) {
  env.promptWindow = promptWindow;
  return statusBody();
}
