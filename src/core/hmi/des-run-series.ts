// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { runLeaseBlocker } from './rv-run-lease';
import { CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';
import { parseDesTimeArg } from './command-arg-validation';
import { control, desEnabled, fastForwardToTime } from './des-run-commands-impl';
import { resolveDesComponentForUser } from './des-component-resolve';
import { queryDesComponents, queryDesStats } from './des-plc-commands';
import type { SimDesComponentState, SimDesStatistics } from '../material-flow/simulation-kernel';

/** Caps against runaway answers (gap #5): explicit oversize arguments are refused, never clipped. */
export const DES_RUN_MAX_SAMPLES = 1000;
export const DES_RUN_MAX_SIGNALS = 50;
export const DES_RUN_MAX_COMPONENTS = 50;
const DEFAULT_SAMPLE_COUNT = 100;
const EPS = 1e-9;

export interface DesRunArgs {
  until: string | number;
  sampleEverySec?: number;
  signals?: string[];
  components?: string[];
}

interface DesRunSample {
  t: number;
  signals: Record<string, boolean | number | string>;
  components: Record<string, Record<string, unknown>>;
}

const invalid = (message: string, details?: Record<string, unknown>): CommandError =>
  new CommandError(message, details, 'invalid-args');

function parseUntil(v: unknown): number {
  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v < 0) throw invalid('until must be a finite non-negative number of seconds or DD:HH:MM:SS');
    return v;
  }
  if (v === undefined) throw invalid('until is required (DD:HH:MM:SS or seconds)');
  try { return parseDesTimeArg('until', v); }
  catch (e) { throw invalid(e instanceof Error ? e.message : String(e)); }
}

function nameList(name: string, v: unknown, max: number): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !x.trim())) throw invalid(`${name} must be an array of non-empty strings`);
  if (v.length > max) throw invalid(`${name} lists ${v.length} entries; at most ${max} are allowed`, { max });
  return v as string[];
}

/** Resolves user-typed component names to DES statistics paths (see {@link resolveDesComponentForUser}). */
function resolveComponents(ctx: CommandContext, inputs: readonly string[], known: readonly string[]) {
  const byInput = new Map<string, string>();
  const unknown: string[] = [];
  const ambiguous: Record<string, string[]> = {};
  for (const input of inputs) {
    const r = resolveDesComponentForUser(ctx.viewer.registry, input, known);
    if (r.kind === 'ok') byInput.set(input, r.path);
    else if (r.kind === 'ambiguous') ambiguous[input] = r.candidates;
    else unknown.push(input);
  }
  return { byInput, unknown, ambiguous };
}

function sampleComponents(
  registry: CommandContext['viewer']['registry'],
  byInput: ReadonlyMap<string, string>, stats: SimDesStatistics, states: readonly SimDesComponentState[],
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [input, path] of byInput) {
    const stat = stats.components.find(c => c.path === path)!;
    const entry: Record<string, unknown> = { state: stat.currentState, totalProcessed: stat.totalProcessed };
    // The path already selects the component. Only enrich its sample with a unique live state:
    // des.components reports node names, while stat.name is a display label. No reference is rebound.
    // Without a registry DESComponent.path joins node names with '/'. Never guess after an exact miss.
    const nodeName = registry ? registry.getNodeExact(stat.path)?.name : stat.path.slice(stat.path.lastIndexOf('/') + 1);
    const same = states.filter(s => s.name === nodeName);
    if (same.length === 1) {
      const s = same[0];
      entry.fill = s.load;
      if (Number.isFinite(s.maxCapacity)) entry.capacity = s.maxCapacity;
      entry.inTransit = s.inTransit;
      entry.blocked = s.blocked;
    }
    out[input] = entry;
  }
  return out;
}

/**
 * `des.run`: fast-forwards the DES from now to `until`, pausing at exact sim times to read signals and
 * component states, and answers samples plus the `des.stats` result in ONE call. Every step runs through
 * the same fast-forward path as `des.fastForward`; the reads reuse the `des.stats` / `des.components` /
 * `des.status` implementations. No wall clock is involved: samples sit at `now + k * sampleEverySec`.
 */
export const desRun: CommandImpl<DesRunArgs> = {
  enabled: (ctx) => runLeaseBlocker() ?? desEnabled(ctx),
  run: async (ctx, args) => {
    if (!args || typeof args !== 'object') throw invalid('des.run needs arguments: { until, sampleEverySec?, signals?, components? }');
    const until = parseUntil(args.until);
    const signals = nameList('signals', args.signals, DES_RUN_MAX_SIGNALS);
    const componentInputs = nameList('components', args.components, DES_RUN_MAX_COMPONENTS);
    const ctl = control(ctx);
    const start = ctl.simTime;
    if (!(until > start)) throw invalid(`until (${until} s) must be after the current sim time (${start} s)`, { simTime: start });
    const step = args.sampleEverySec === undefined ? (until - start) / DEFAULT_SAMPLE_COUNT : args.sampleEverySec;
    if (typeof step !== 'number' || !Number.isFinite(step) || step <= 0) throw invalid('sampleEverySec must be a positive number of sim seconds');
    const count = Math.ceil((until - start) / step - EPS);
    if (count > DES_RUN_MAX_SAMPLES) {
      throw invalid(`sampleEverySec ${step} gives ${count} samples; at most ${DES_RUN_MAX_SAMPLES} are allowed`, { samples: count, max: DES_RUN_MAX_SAMPLES });
    }
    // Unknown names are refused with the list BEFORE anything runs.
    const store = ctx.viewer.signalStore;
    const unknownSignals = signals.filter(n => !store || store.get(n) === undefined);
    const stats0 = ctl.statistics?.();
    const { byInput, unknown: unknownComponents, ambiguous } = resolveComponents(
      ctx, componentInputs, (stats0?.components ?? []).map(c => c.path));
    const ambiguousNames = Object.keys(ambiguous);
    if (unknownSignals.length || unknownComponents.length || ambiguousNames.length) {
      throw new CommandError(
        `${[
          unknownSignals.length ? `Unknown signals: ${unknownSignals.join(', ')}` : '',
          unknownComponents.length ? `Unknown components: ${unknownComponents.join(', ')}` : '',
          ...ambiguousNames.map(n => `Ambiguous component '${n}': candidates ${ambiguous[n].join(', ')}`),
        ].filter(Boolean).join('; ')}`,
        { unknownSignals, unknownComponents, ambiguousComponents: ambiguous }, 'invalid-args');
    }

    const samples: DesRunSample[] = [];
    let truncatedReason: string | undefined;
    const onAbort = () => ctl.cancelFastForward?.();
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (let i = 1; i <= count; i++) {
        if (ctx.signal?.aborted) { truncatedReason = 'cancelled'; break; }
        const t = i === count ? until : start + i * step;
        const reached = await fastForwardToTime(ctx, ctl, t);
        if (!reached) { truncatedReason = ctx.signal?.aborted ? 'cancelled' : 'run-not-completed (cancelled, busy, reset or mode switch)'; break; }
        if (ctl.simTime < t - EPS) { truncatedReason = 'run-ended-before-target'; break; }
        const sample: DesRunSample = { t: ctl.simTime, signals: {}, components: {} };
        for (const name of signals) sample.signals[name] = store!.get(name) as boolean | number | string;
        if (byInput.size) {
          const stats = JSON.parse(await queryDesStats(ctx.viewer)) as SimDesStatistics;
          const states = (JSON.parse(await queryDesComponents(ctx.viewer, false)) as { components: SimDesComponentState[] }).components;
          sample.components = sampleComponents(ctx.viewer.registry, byInput, stats, states);
        }
        samples.push(sample);
      }
    } finally {
      ctx.signal?.removeEventListener('abort', onAbort);
    }

    const { desStatus } = await import('../diagnostics/diagnose-commands');
    const status = await desStatus.run(ctx, {}) as { runState: string; reason: string; processed: number | string };
    const result: Record<string, unknown> = {
      samples,
      stats: JSON.parse(await queryDesStats(ctx.viewer)),
      endTime: ctl.simTime,
      runState: status.runState,
      reason: status.reason,
      processed: status.processed,
    };
    if (truncatedReason) {
      result.truncated = true;
      result.truncatedReason = truncatedReason === 'run-ended-before-target'
        ? `run ended at sim time ${ctl.simTime} before target ${until} (${status.reason})` : truncatedReason;
    }
    return result;
  },
};
