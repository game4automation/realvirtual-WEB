// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { bootSkips } from '../engine/rv-follower-flag';
import type { RVViewer } from '../rv-viewer';
import { RV_VERSION } from '../rv-version';
import { getActiveContexts } from '../hmi/ui-context-store';
import { getHmiVisible } from '../hmi/hmi-visibility-store';
import { getProblems } from '../hmi/problems-store';
import { fetchGatewayHealth } from '../hmi/connect-config-ops';
import { isServedByConnectOrigin } from '../hmi/connect-state';
import { redactUrl } from './rv-diagnostics-redact';
import {
  diagnosticsCollector, getDiagnosticsEntries, subscribeDiagnosticsEntries,
  type DiagEntry, type DiagTabState,
} from './rv-diagnostics-collector';

const MAX_BATCH_COUNT = 200;
const MAX_BATCH_BYTES = 200 * 1024;
const MAX_QUEUE = 5000;
const ONE_SECOND = 1000;
const encoder = new TextEncoder();

interface QueuedAcknowledgement { sequence: number; acknowledged: boolean; dropped: boolean }

export interface DiagnosticsStreamerOptions {
  fetch?: typeof fetch;
  now?: () => number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  servedByConnect?: () => Promise<boolean>;
  sendDebug?: boolean;
}

let viewer: RVViewer | null = null;
let connectOrigin: boolean | null = null;

export async function isDiagnosticsConnectOrigin(): Promise<boolean> {
  // A follower tab neither probes the origin for a gateway nor streams logs (plan-789).
  if (bootSkips('diagnostics-connect')) return false;
  if (connectOrigin !== null) return connectOrigin;
  if (typeof window === 'undefined') return false;
  if (isServedByConnectOrigin()) return (connectOrigin = true);
  try {
    await fetchGatewayHealth(window.location.origin);
    return (connectOrigin = true);
  } catch {
    return (connectOrigin = false);
  }
}

export function resetDiagnosticsConnectOriginForTests(value: boolean | null = null): void {
  connectOrigin = value;
}

function truncateEntry(entry: DiagEntry, hard = false): DiagEntry {
  const msgMax = hard ? 2000 : 8000;
  const stackMax = hard ? 4000 : 16000;
  return {
    ...entry,
    msg: entry.msg.slice(0, msgMax),
    ...(entry.stack ? { stack: entry.stack.slice(0, stackMax) } : {}),
  };
}

function bodyOf(entries: readonly DiagEntry[]): string {
  return JSON.stringify({ entries });
}

export function batchByUtf8(entries: readonly DiagEntry[], byteLimit = MAX_BATCH_BYTES): DiagEntry[] {
  const batch: DiagEntry[] = [];
  // Running size of `{"entries":[...]}`: the envelope plus each entry and its separating comma,
  // so every entry is encoded once instead of re-encoding the whole candidate body per step.
  let bytes = encoder.encode(bodyOf([])).byteLength;
  for (const raw of entries.slice(0, MAX_BATCH_COUNT)) {
    const entry = truncateEntry(raw);
    const entryBytes = encoder.encode(JSON.stringify(entry)).byteLength + (batch.length > 0 ? 1 : 0);
    if (bytes + entryBytes > byteLimit) break;
    bytes += entryBytes;
    batch.push(entry);
  }
  if (batch.length === 0 && entries.length > 0) batch.push(truncateEntry(entries[0], true));
  return batch;
}

export class DiagnosticsStreamer {
  private queue: DiagEntry[] = [];
  private sequence = 0;
  private readonly acknowledgements = new WeakMap<DiagEntry, QueuedAcknowledgement>();
  private inFlight = new Set<DiagEntry>();
  private started = false;
  private active = false;
  private disabledReason: string | null = null;
  private rejectedBatches = 0;
  private droppedEntries = 0;
  private lastRejectedStatus: number | null = null;
  private sending = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private backoffMs = ONE_SECOND;
  private lastRequestAt = 0;
  private batchCountLimit = MAX_BATCH_COUNT;
  private unsubscribe: (() => void) | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly servedByConnect: () => Promise<boolean>;
  private readonly sendDebug: boolean;

  constructor(options: DiagnosticsStreamerOptions = {}) {
    this.fetchFn = options.fetch ?? fetch.bind(globalThis);
    this.now = options.now ?? Date.now;
    this.setTimer = options.setTimeout ?? globalThis.setTimeout.bind(globalThis);
    this.clearTimer = options.clearTimeout ?? globalThis.clearTimeout.bind(globalThis);
    this.servedByConnect = options.servedByConnect ?? isDiagnosticsConnectOrigin;
    // CONNECT's default server level is info. Debug is deliberately opt-in so routine
    // model detail does not consume disk/bandwidth; trace is never streamed.
    this.sendDebug = options.sendDebug ?? false;
  }

  async start(): Promise<void> {
    if (bootSkips('diagnostics-connect')) return;
    if (this.started || this.disabledReason !== null) return;
    this.started = true;
    this.unsubscribe = subscribeDiagnosticsEntries(entry => {
      this.enqueue(entry);
      if (entry.cat === 'react') this.enqueue(createTabStateEntry());
    });
    this.active = await this.servedByConnect();
    if (!this.active) return;
    for (const entry of getDiagnosticsEntries({ sinceMs: 15 * 60_000 })) this.enqueue(entry);
    this.enqueue(createTabStateEntry());
    this.schedule(0);
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
    this.started = false;
  }

  enqueue(entry: DiagEntry): void {
    if (entry.kind !== 'state' && (entry.lvl === 'trace' || (entry.lvl === 'debug' && !this.sendDebug))) return;
    const prepared = truncateEntry(entry);
    this.acknowledgements.set(prepared, { sequence: ++this.sequence, acknowledged: false, dropped: false });
    // State is time-sensitive (especially immediately before an export), so it
    // precedes an older log backlog while ordinary logs remain FIFO.
    if (entry.kind === 'state') this.queue.unshift(prepared);
    else this.queue.push(prepared);
    if (this.queue.length > MAX_QUEUE) this.markDropped(this.queue.splice(0, this.queue.length - MAX_QUEUE));
    if (this.active) this.schedule(ONE_SECOND);
  }

  async flush(): Promise<void> {
    if (this.timer !== null) { this.clearTimer(this.timer); this.timer = null; }
    if (!this.active || this.sending || this.queue.length === 0) return;
    const wait = Math.max(0, ONE_SECOND - (this.now() - this.lastRequestAt));
    if (wait > 0) { this.schedule(wait); return; }
    this.sending = true;
    let batch = batchByUtf8(this.queue.slice(0, this.batchCountLimit));
    try {
      while (batch.length > 0) {
        this.lastRequestAt = this.now();
        // The queue may change while the request is in flight (a state snapshot is unshifted to
        // the front), so the sent entries are removed by identity, never by position.
        const sent = new Set(this.queue.slice(0, batch.length));
        this.inFlight = sent;
        const dropSent = () => { this.queue = this.queue.filter(e => !sent.has(e)); };
        const response = await this.fetchFn('/diag/client-log', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bodyOf(batch),
        });
        if (response.ok) {
          for (const entry of sent) this.acknowledgements.get(entry)!.acknowledged = true;
          dropSent();
          this.backoffMs = ONE_SECOND;
          this.batchCountLimit = MAX_BATCH_COUNT;
          break;
        }
        if (response.status === 413) {
          if (batch.length > 1) this.batchCountLimit = Math.max(1, Math.floor(batch.length / 2));
          else {
            const harder = truncateEntry(batch[0], true);
            const index = this.queue.findIndex(e => sent.has(e));
            if (index >= 0) {
              if (harder.msg === batch[0].msg && harder.stack === batch[0].stack) this.markDropped(this.queue.splice(index, 1));
              else {
                this.acknowledgements.set(harder, this.acknowledgements.get(this.queue[index])!);
                this.queue[index] = harder;
              }
            }
          }
          this.schedule(ONE_SECOND);
          break;
        }
        if (response.status === 404 || response.status === 405) {
          this.active = false;
          this.disabledReason = `/diag/client-log answered ${response.status}`;
          if (this.timer !== null) this.clearTimer(this.timer);
          this.timer = null;
          console.warn(`[diagnostics] CONNECT has no client-log receiver (${response.status}): browser log streaming is off for this session.`);
        } else if (response.status === 429 || response.status >= 500) this.retry();
        else {
          if (response.status >= 400 && response.status < 500) {
            this.rejectedBatches += 1;
            this.droppedEntries += batch.length;
            this.lastRejectedStatus = response.status;
          }
          this.markDropped(sent);
          dropSent();
        }
        break;
      }
    } catch { this.retry(); }
    finally {
      this.inFlight = new Set();
      this.sending = false;
      if (this.queue.length > 0 && this.timer === null) this.schedule(this.backoffMs);
    }
  }

  /** Wait for CONNECT to acknowledge the queue watermark captured at this call, across batches
   * and an already-running request. Later entries never extend the wait. A beacon is not an ACK. */
  async flushAndWait(timeoutMs = 5000, signal?: AbortSignal): Promise<boolean> {
    const watermark = this.sequence;
    const pending = [...new Set([...this.queue, ...this.inFlight])]
      .map(entry => this.acknowledgements.get(entry)!)
      .filter(entry => entry.sequence <= watermark);
    const deadline = this.now() + timeoutMs;
    // Do not await flush: even a fetch that never settles must respect this deadline.
    void this.flush();
    while (pending.some(entry => !entry.acknowledged)) {
      if (signal?.aborted || !this.active || this.now() >= deadline
        || pending.some(entry => entry.dropped && !entry.acknowledged)) return false;
      await new Promise<void>(resolve => this.setTimer(resolve, Math.min(25, Math.max(1, deadline - this.now()))));
    }
    return true;
  }

  flushBeacon(): boolean {
    if (!this.active || this.queue.length === 0 || typeof navigator.sendBeacon !== 'function') return false;
    const batch = batchByUtf8(this.queue, 60 * 1024);
    if (batch.length === 0) return false;
    const ok = navigator.sendBeacon('/diag/client-log', new Blob([bodyOf(batch)], { type: 'application/json' }));
    if (ok) this.markDropped(this.queue.splice(0, batch.length));
    return ok;
  }

  getQueueForTests(): readonly DiagEntry[] { return this.queue; }
  getStatus(): { active: boolean; disabledReason: string | null; rejectedBatches: number; droppedEntries: number; lastRejectedStatus: number | null; queued: number } {
    return {
      active: this.active, disabledReason: this.disabledReason,
      rejectedBatches: this.rejectedBatches, droppedEntries: this.droppedEntries,
      lastRejectedStatus: this.lastRejectedStatus, queued: this.queue.length,
    };
  }
  clearQueueForTests(): void {
    this.markDropped(this.queue);
    this.queue = [];
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private markDropped(entries: Iterable<DiagEntry>): void {
    for (const entry of entries) this.acknowledgements.get(entry)!.dropped = true;
  }

  private retry(): void {
    this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
    this.schedule(this.backoffMs);
  }

  private schedule(delay: number): void {
    if (!this.active || this.timer !== null) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.flush();
    }, delay);
  }
}

export const diagnosticsStreamer = new DiagnosticsStreamer();
export function getDiagnosticsStreamerStatus(): ReturnType<DiagnosticsStreamer['getStatus']> {
  return diagnosticsStreamer.getStatus();
}
let installPromise: Promise<void> | null = null;

export function installDiagnosticsStreamer(): Promise<void> {
  if (bootSkips('diagnostics-connect')) return Promise.resolve();
  if (!installPromise) {
    installPromise = diagnosticsStreamer.start();
    window.addEventListener('pagehide', () => diagnosticsStreamer.flushBeacon());
    setInterval(() => queueTabStateSnapshot(), 60_000);
  }
  return installPromise;
}

export function attachDiagnosticsViewer(next: RVViewer): void {
  viewer = next;
  next.on('model-loaded', queueTabStateSnapshot);
  next.on('mode-changed', queueTabStateSnapshot);
}

export function createTabState(): DiagTabState {
  try {
    const allProblems = [...getProblems()].sort((a, b) => b.at - a.at);
    const shown = allProblems.slice(0, 100);
    return {
      tab: diagnosticsCollector.tab,
      version: RV_VERSION.version,
      userAgent: typeof navigator === 'undefined' ? '' : navigator.userAgent,
      url: typeof location === 'undefined' ? '' : redactUrl(location.href),
      mode: viewer?.modes.activeMode ?? 'unknown',
      ...(viewer?.currentModelUrl ? { model: redactUrl(viewer.currentModelUrl) } : {}),
      hmi: {
        reactRootMounted: typeof document !== 'undefined' && !!document.getElementById('react-root'),
        uiContext: [...getActiveContexts()].slice(0, 32),
        hmiVisible: getHmiVisible(),
      },
      webgpu: viewer?.rendererKind === 'webgpu',
      problems: shown.map(p => ({ id: p.id, severity: p.severity, title: p.title.slice(0, 300) })),
      ...(allProblems.length > shown.length ? { problemsTruncated: allProblems.length - shown.length } : {}),
    };
  } catch {
    return {
      tab: diagnosticsCollector.tab, version: RV_VERSION.version, userAgent: '', url: '', mode: 'unknown',
      hmi: { reactRootMounted: false, uiContext: [], hmiVisible: true }, webgpu: false, problems: [],
    };
  }
}

export function createTabStateEntry(): DiagEntry {
  return {
    t: new Date().toISOString(), src: 'web', lvl: 'info', kind: 'state', state: createTabState(),
    cat: 'state', msg: 'Tab state', tab: diagnosticsCollector.tab,
  };
}

export function queueTabStateSnapshot(): DiagEntry {
  const entry = createTabStateEntry();
  diagnosticsStreamer.enqueue(entry);
  return entry;
}

export async function flushDiagnosticsStreamer(timeoutMs = 5000, signal?: AbortSignal): Promise<boolean> {
  return diagnosticsStreamer.flushAndWait(timeoutMs, signal);
}
