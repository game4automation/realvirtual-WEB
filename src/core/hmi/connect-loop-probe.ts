// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandImpl } from './rv-command-registry';
import { commandRegistry } from './rv-command-registry';
import type { RVViewer } from '../rv-viewer';
import { createStore } from './create-store';
import { getConnectSnapshot, subscribeConnectStore } from './connect-store';
import { connectRestFetch } from './connect-rest';
import { connectWriteSeatRefusal } from './connect-write-seat-refusal';

export interface LoopProbeArgs {
  outSignal: string;
  inSignal: string;
  samples?: number;
  pauseMs?: number;
  timeoutMs?: number;
}

export interface LoopProbeStatus {
  state: 'idle' | 'running' | 'done' | 'aborted';
  reason: string | null;
  outSignal: string | null;
  inSignal: string | null;
  requested: number;
  completed: number;
  samples: number;
  timeouts: number;
  meanMs: number | null;
  minMs: number | null;
  maxMs: number | null;
  p95Ms: number | null;
  performance?: string;
  startedUtc?: string | null;
  finishedUtc?: string | null;
}

export interface LoopProbeDraft {
  outSignal: string;
  inSignal: string;
  samples: string;
  pauseMs: string;
  timeoutMs: string;
}

interface LoopProbeState {
  status: LoopProbeStatus | null;
  starting: boolean;
  checking: boolean;
  error: string | null;
  statusError: string | null;
  supported: boolean | null;
  serverUrl: string;
  draft: LoopProbeDraft;
}

// This module is lazy. Drafts and results live here, independently of either UI's lifetime.
const gateways = new Map<string, LoopProbeState>();
const changes = createStore({});
function snapshot(serverUrl = getConnectSnapshot().serverUrl): LoopProbeState {
  let value = gateways.get(serverUrl);
  if (!value) {
    value = { status: null, starting: false, checking: false, error: null, statusError: null,
      supported: null, serverUrl,
      draft: { outSignal: '', inSignal: '', samples: '200', pauseMs: '100', timeoutMs: '2000' } };
    gateways.set(serverUrl, value);
  }
  return value;
}
const state = {
  getSnapshot: () => snapshot(),
  subscribe: changes.subscribe,
  set: (patch: Partial<LoopProbeState>, serverUrl = getConnectSnapshot().serverUrl) => {
    gateways.set(serverUrl, { ...snapshot(serverUrl), ...patch });
    changes.notify();
  },
};
export const getLoopProbeSnapshot = state.getSnapshot;
export const subscribeLoopProbe = state.subscribe;

export function patchLoopProbeDraft(patch: Partial<LoopProbeDraft>, serverUrl = getConnectSnapshot().serverUrl): void {
  state.set({ draft: { ...snapshot(serverUrl).draft, ...patch } }, serverUrl);
}

// One shared status request/timer for the summary and the expanded form. No idle polling,
// and no UI lifetime cancellation of a gateway-owned measurement.
const observers = new Map<symbol, RVViewer | undefined>();
let timer: ReturnType<typeof setTimeout> | undefined;
const pending = new Map<string, Promise<void>>();
let stopGateway: (() => void) | undefined;
let stopState: (() => void) | undefined;

function schedulePoll(): void {
  clearTimeout(timer);
  timer = undefined;
  const s = snapshot();
  if (!observers.size || connectionRefusal() || pending.has(s.serverUrl) ||
      s.starting || s.checking || s.supported === false || s.status?.state !== 'running') return;
  timer = setTimeout(() => { timer = undefined; void refreshLoopProbe(); }, 500);
}

function refreshLoopProbe(): Promise<void> {
  const serverUrl = getConnectSnapshot().serverUrl;
  const existing = pending.get(serverUrl);
  if (existing) return existing;
  if (!observers.size || connectionRefusal()) return Promise.resolve();
  clearTimeout(timer);
  timer = undefined;
  state.set({ checking: true }, serverUrl);
  const viewer = observers.values().next().value;
  const promise = commandRegistry.execute('connect.loopProbe.status', {}, { origin: 'ui', ...(viewer ? { viewer } : {}) })
    .then(() => undefined).finally(() => {
      if (pending.get(serverUrl) === promise) pending.delete(serverUrl);
      state.set({ checking: false }, serverUrl);
      schedulePoll();
    });
  pending.set(serverUrl, promise);
  return promise;
}

/** Refresh on every mount/reopen; share an in-flight request if both views mount together. */
export function observeLoopProbe(viewer?: RVViewer): () => void {
  const token = Symbol();
  observers.set(token, viewer);
  if (observers.size === 1) {
    let gatewayKey = `${getConnectSnapshot().serverUrl}|${connectionRefusal() ?? ''}`;
    stopGateway = subscribeConnectStore(() => {
      const key = `${getConnectSnapshot().serverUrl}|${connectionRefusal() ?? ''}`;
      if (key === gatewayKey) return;
      gatewayKey = key;
      changes.notify();
      schedulePoll();
      void refreshLoopProbe();
    });
    stopState = state.subscribe(schedulePoll);
  }
  void refreshLoopProbe();
  return () => {
    observers.delete(token);
    if (observers.size) return;
    clearTimeout(timer);
    timer = undefined;
    stopGateway?.(); stopState?.();
    stopGateway = stopState = undefined;
  };
}

export const LOOP_PROBE_LIMITS = {
  samples: { min: 10, max: 5000, initial: 200, label: 'Samples' },
  pauseMs: { min: 0, max: 5000, initial: 100, label: 'Pause' },
  timeoutMs: { min: 100, max: 60000, initial: 2000, label: 'Timeout' },
} as const;

export function loopProbeArgs(raw: Partial<LoopProbeArgs> | undefined): Required<LoopProbeArgs> {
  return { outSignal: typeof raw?.outSignal === 'string' ? raw.outSignal.trim() : '',
    inSignal: typeof raw?.inSignal === 'string' ? raw.inSignal.trim() : '',
    samples: raw?.samples ?? 200, pauseMs: raw?.pauseMs ?? 100, timeoutMs: raw?.timeoutMs ?? 2000 };
}

export function loopProbeValidation(raw: Partial<LoopProbeArgs> | undefined): string | null {
  const args = loopProbeArgs(raw);
  if (!args.outSignal) return 'Select a PLC output signal.';
  if (!args.inSignal) return 'Select a PLC input signal.';
  if (args.outSignal === args.inSignal) return 'Input signal must differ from output signal.';
  for (const key of ['samples', 'pauseMs', 'timeoutMs'] as const) {
    const { min, max, label } = LOOP_PROBE_LIMITS[key];
    if (!Number.isInteger(args[key]) || args[key] < min || args[key] > max) return `${label} must be an integer between ${min} and ${max}.`;
  }
  return null;
}

const connectionRefusal = (): string | null => {
  const s = getConnectSnapshot();
  return s.state !== 'connected' || s.gatewayUnreachable ? 'Not connected to a CONNECT gateway.' : null;
};

let requestSequence = 0;
const acceptedSequences = new Map<string, number>();
function syncGateway(): string {
  return getConnectSnapshot().serverUrl;
}

async function request(method: 'GET' | 'POST', args?: Required<LoopProbeArgs>, signal?: AbortSignal): Promise<LoopProbeStatus> {
  const serverUrl = syncGateway();
  const ticket = ++requestSequence;
  if (method === 'POST') acceptedSequences.set(serverUrl, ticket);
  try {
    const response = await connectRestFetch(`${serverUrl}/diagnose/loop-probe`, {
      method, signal, ...(args ? { body: JSON.stringify(args) } : {}),
    });
    if (!response.ok) {
      if (response.status === 404 || response.status === 405) {
        if (!signal?.aborted && getConnectSnapshot().serverUrl === serverUrl) state.set({ supported: false, serverUrl });
        throw new Error('This CONNECT gateway does not support response time measurement. Update CONNECT.');
      }
      const body = await response.json().catch(() => null) as { message?: string; error?: string } | null;
      throw new Error(body?.message || body?.error || `HTTP ${response.status}: ${response.statusText}`);
    }
    const status = await response.json() as LoopProbeStatus;
    if (!['idle', 'running', 'done', 'aborted'].includes(status.state)) throw new Error('CONNECT returned an invalid measurement status.');
    if (getConnectSnapshot().serverUrl !== serverUrl) throw new Error('The CONNECT gateway changed.');
    if (!signal?.aborted && ticket >= (acceptedSequences.get(serverUrl) ?? 0)) {
      acceptedSequences.set(serverUrl, ticket);
      state.set({ status, statusError: null, supported: true, ...(method === 'POST' ? { error: null } : {}), serverUrl });
    }
    return status;
  } catch (err) {
    if (!signal?.aborted && getConnectSnapshot().serverUrl === serverUrl && ticket >= (acceptedSequences.get(serverUrl) ?? 0)) {
      const message = err instanceof Error ? err.message : 'Request failed.';
      state.set({ ...(method === 'POST' ? { error: message } : { statusError: message }), serverUrl });
    }
    throw err;
  }
}

export const loopProbeRunImpl: CommandImpl<LoopProbeArgs, LoopProbeStatus> = {
  enabled: (_ctx, args) => {
    // The probe writes a PLC output as a measurement: in a read-only tab (CONNECT write seat held
    // elsewhere) it refuses like the other commands that write to the control (plan-2400 O6).
    const reason = connectionRefusal() ?? connectWriteSeatRefusal() ?? loopProbeValidation(args);
    if (reason) return { reason };
    const s = state.getSnapshot();
    if (s.serverUrl === getConnectSnapshot().serverUrl && s.supported === false) return { reason: 'This CONNECT gateway does not support response time measurement. Update CONNECT.' };
    if (s.checking) return { reason: 'Loading response time status.' };
    return s.serverUrl === getConnectSnapshot().serverUrl && (s.starting || s.status?.state === 'running')
      ? { reason: 'A response time measurement is already running.' } : true;
  },
  run: async (ctx, args) => {
    const serverUrl = syncGateway();
    state.set({ starting: true, error: null, serverUrl });
    try { return await request('POST', loopProbeArgs(args), ctx.signal); }
    finally { state.set({ starting: false }, serverUrl); }
  },
};

export const loopProbeStatusImpl: CommandImpl<Record<string, never>, unknown> = {
  enabled: () => { const reason = connectionRefusal(); return reason ? { reason } : true; },
  run: async ctx => ({ ...await request('GET', undefined, ctx.signal), signalChain: (await import('../../interfaces/signal-chain-summary')).signalChainSummary() }),
};
