// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * signal-trace-commands — `signal.trace.*` (plan-2337): record signal changes
 * in the browser tab and compare two recordings ({@link SignalTraceBook}).
 * plan-2467 added `*` patterns, the readable entries (`signal.trace.result`)
 * and the `toolbar-status` indicator.
 *
 * | Command               | Door          | Class |
 * |-----------------------|---------------|-------|
 * | `signal.trace.start`  | `web_execute` | edit  |
 * | `signal.trace.stop`   | `web_execute` | edit  |
 * | `signal.trace.list`   | `web_query`   | read  |
 * | `signal.trace.result` | `web_query`   | read  |
 * | `signal.trace.compare`| `web_query`   | read  |
 *
 * `start` / `stop` change nothing in the model and write no signal: they are
 * runtime commands — no history step, never a macro line (contract-commands-mcp
 * 3 / 6) — and carry the `edit` class explicitly, because the `signal.` prefix
 * would otherwise derive the much stricter `signal` class for a call that
 * cannot write one (contract-commands-mcp 7).
 *
 * The debug-category commands (`debug.*`, plan-2467) register together with
 * these: both are the AI's diagnosis switches.
 */

import type { RVViewer } from '../rv-viewer';
import {
  commandRegistry,
  CommandError,
  type CommandArgType,
  type CommandDescriptor,
  type CommandEnabled,
  type CommandImpl,
  type CommandRegistry,
} from './rv-command-registry';
import { TRACE_DEFAULT_TOLERANCE, TRACE_LOG_MAX, TRACE_MAX_SEC, traceBookFor, type TraceHost } from '../engine/rv-signal-trace';
import { createDebugCommandDescriptors } from './debug-commands';

const book = (viewer: RVViewer) => traceBookFor(viewer as unknown as TraceHost);

const viewerEnabled = ({ viewer }: { viewer?: RVViewer }): CommandEnabled => (viewer ? true : { reason: 'No viewer.' });

/** The indicator is registered on the first start, per viewer — its code loads only then (ui-surfaces 10). */
const indicatorFor = new WeakSet<object>();
function ensureIndicator(viewer: RVViewer): void {
  const reg = (viewer as { uiRegistry?: { register(p: unknown): void } }).uiRegistry;
  if (!reg || indicatorFor.has(viewer)) return;
  indicatorFor.add(viewer);
  void import('./SignalTracePill').then(({ SIGNAL_TRACE_UI }) => reg.register(SIGNAL_TRACE_UI)).catch(() => indicatorFor.delete(viewer));
}

const traceStart: CommandImpl<{ signals: string[] | string; maxSec?: number }, unknown> = {
  enabled: (ctx, args) => {
    const v = viewerEnabled(ctx);
    if (v !== true) return v;
    const list = Array.isArray(args?.signals) ? args.signals : typeof args?.signals === 'string' ? [args.signals] : [];
    return list.length > 0 ? true : { reason: 'signals must name at least one signal (exact names or `*` patterns).' };
  },
  run: ({ viewer }, args) => {
    const signals = Array.isArray(args.signals) ? args.signals : [args.signals];
    const maxSec = typeof args.maxSec === 'number' ? args.maxSec : 60;
    let summary;
    try {
      summary = book(viewer).start(signals, maxSec);
    } catch (e) {
      throw new CommandError(e instanceof Error ? e.message : String(e), undefined, 'disabled');
    }
    ensureIndicator(viewer);
    return summary;
  },
};

const traceStop: CommandImpl<{ id?: string }, unknown> = {
  enabled: (ctx, args) => {
    const v = viewerEnabled(ctx);
    if (v !== true) return v;
    return args?.id === undefined || (typeof args.id === 'string' && args.id) ? true : { reason: 'id must be a trace id (from signal.trace.start), or omitted to stop every running trace.' };
  },
  run: ({ viewer }, { id }) => {
    if (id === undefined) return { stopped: book(viewer).stopAll() };
    const summary = book(viewer).stop(id);
    if (!summary) throw new CommandError(`Unknown trace "${id}".`, { traces: book(viewer).list().map((t) => t.id) }, 'disabled');
    return summary;
  },
};

const traceList: CommandImpl<Record<string, never>, unknown> = {
  enabled: viewerEnabled,
  run: ({ viewer }) => ({ traces: book(viewer).list() }),
};

const traceResult: CommandImpl<{ id?: string; since?: number; limit?: number; signal?: string }, unknown> = {
  enabled: (ctx, args) => {
    const v = viewerEnabled(ctx);
    if (v !== true) return v;
    if (args?.id !== undefined && (typeof args.id !== 'string' || !args.id)) return { reason: 'id must be a trace id or omitted.' };
    if (args?.since !== undefined && (typeof args.since !== 'number' || !Number.isFinite(args.since))) return { reason: 'since must be a number (an entry seq).' };
    if (args?.limit !== undefined && (typeof args.limit !== 'number' || !(args.limit >= 1) || args.limit > TRACE_LOG_MAX)) return { reason: `limit must be between 1 and ${TRACE_LOG_MAX}.` };
    if (args?.signal !== undefined && typeof args.signal !== 'string') return { reason: 'signal must be a signal name.' };
    return true;
  },
  run: ({ viewer }, args) => {
    const result = book(viewer).result(args ?? {});
    if (!result) {
      const traces = book(viewer).list().map((t) => t.id);
      throw new CommandError(args?.id ? `Unknown trace "${args.id}".` : 'No trace yet — start one with signal.trace.start.', { traces }, 'disabled');
    }
    return result;
  },
};

const traceCompare: CommandImpl<{ a: string; b: string; tol?: number }, unknown> = {
  enabled: (ctx, args) => {
    const v = viewerEnabled(ctx);
    if (v !== true) return v;
    if (typeof args?.a !== 'string' || typeof args?.b !== 'string' || !args.a || !args.b) return { reason: 'a and b are required (trace ids).' };
    if (args.tol !== undefined && (typeof args.tol !== 'number' || !(args.tol >= 0))) return { reason: 'tol must be a number ≥ 0.' };
    return true;
  },
  run: ({ viewer }, { a, b, tol }) => {
    const result = book(viewer).compare(a, b, tol ?? TRACE_DEFAULT_TOLERANCE);
    if (!result) throw new CommandError(`Unknown trace "${book(viewer).list().some((t) => t.id === a) ? b : a}".`, { traces: book(viewer).list().map((t) => t.id) }, 'disabled');
    return result;
  },
};

interface Spec {
  id: string;
  label: string;
  readOnly: boolean;
  argsSchema: Readonly<Record<string, CommandArgType>>;
  impl: CommandImpl<never, unknown>;
}

const SPECS: Spec[] = [
  { id: 'signal.trace.start', label: 'Start signal trace', readOnly: false, argsSchema: { signals: 'string[]', maxSec: 'number' }, impl: traceStart as CommandImpl<never, unknown> },
  { id: 'signal.trace.stop', label: 'Stop signal trace', readOnly: false, argsSchema: { id: 'string' }, impl: traceStop as CommandImpl<never, unknown> },
  { id: 'signal.trace.list', label: 'signal.trace.list', readOnly: true, argsSchema: {}, impl: traceList as CommandImpl<never, unknown> },
  { id: 'signal.trace.result', label: 'signal.trace.result', readOnly: true, argsSchema: { id: 'string', since: 'number', limit: 'number', signal: 'string' }, impl: traceResult as CommandImpl<never, unknown> },
  { id: 'signal.trace.compare', label: 'signal.trace.compare', readOnly: true, argsSchema: { a: 'string', b: 'string', tol: 'number' }, impl: traceCompare as CommandImpl<never, unknown> },
];

/** The descriptors (testable seam: no registry side effect). */
export function createSignalTraceCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  return SPECS.map((s) => ({
    id: s.id, label: s.label, readOnly: s.readOnly,
    // A trace writes no signal: `edit`, not the `signal` class its prefix would derive.
    ...(s.readOnly ? {} : { toolClass: 'edit' as const }),
    scope: 'none' as const, available: true, unavailableReason: 'Not available',
    argsSchema: s.argsSchema, eagerImpl: s.impl, impl: () => Promise.resolve(s.impl),
  }));
}

/** maxSec upper bound, re-exported for the help text. */
export { TRACE_MAX_SEC };

const registered = new WeakSet<CommandRegistry>();

/** Idempotent eager registration — the trace commands and the debug-category commands. */
export function ensureSignalTraceCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of [...createSignalTraceCommandDescriptors(), ...createDebugCommandDescriptors()]) registry.register(d);
}
