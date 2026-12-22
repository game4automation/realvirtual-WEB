// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plc-chain-status-impl — the BODY of `plc.chainStatus` (plan-2337).
 *
 * Loaded on demand only: the descriptor in `plc-chain-status-command.ts`
 * reaches this file through `import()`, so the evaluation and its observation
 * book never ride in the startup graph (contract-tier-boundary 7,
 * tests/bundle-eager-imports.node.test.ts).
 */

import { CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';
import { getPlcControl, getPlcRuntime } from '../plc-control';
import type { PlcChainQuery } from '../plc-chain-types';

/** The chain-status reason a public build without the private PLC gives (contract-tier-boundary 6). */
export const PLC_CHAIN_UNAVAILABLE = 'plc.chainStatus is unavailable in this build (it needs the virtual PLC of realvirtual Commercial).';

/**
 * First-observation times for an EXTERNAL PLC (G3), one book per viewer:
 * `<program>\u0000<stepVar>` → value + since (wall ms). A book belongs to ONE
 * model, ONE simulation run and ONE set of external sources — a model change,
 * a simulation reset or another external source starts it afresh, so a new
 * model never inherits an old dwell time. Only the chains of the latest query
 * are kept: the book never grows beyond the chains of the loaded programs.
 */
interface ObservationBook {
  openId: unknown;
  root: unknown;
  resetSeq: unknown;
  source: string;
  entries: Map<string, { step: number | 'unknown'; since: number }>;
}
const observationBooks = new WeakMap<object, ObservationBook>();

/** The store slice the external coupling check reads. */
type CouplingStore = Pick<NonNullable<CommandContext['viewer']['signalStore']>,
  'get' | 'getSignalProviders' | 'isSignalProviderConnected' | 'isInterfaceSynchronized' | 'getLastUpdateTs'>;

/**
 * Provider keys that ACTIVELY feed `signal` from an external controller: the
 * provider is connected and its interface synchronised. A disabled, separated
 * or not yet synchronised interface couples nothing (G3).
 */
function activeProviderKeys(store: CouplingStore | null, signal: string): string[] {
  if (!store) return [];
  const keys: string[] = [];
  for (const p of store.getSignalProviders(signal)) {
    if (store.isSignalProviderConnected(p) && store.isInterfaceSynchronized(p.interfaceId)) {
      keys.push(`${p.interfaceId}\u0000${p.topic ?? ''}`);
    }
  }
  return keys;
}

/**
 * `plc.chainStatus` (plan-2337): per ST program the active step of each
 * `CASE <stepVar> OF` chain, its dwell time and the transitions it waits on.
 * The descriptor is open, the AST evaluation is private (`PlcControl.chainStatus`);
 * without it the command answers "unavailable" and loads nothing private
 * (contract-tier-boundary 5 / 6 / 7).
 *
 * External PLC (an interface took over the outputs, G3): values come only from
 * signals coupled to it; the dwell time counts from this observer's first sight
 * of the step and the program is never claimed verified (`sourceVerified: false`).
 */
export const plcChainStatus: CommandImpl<{ program?: string }> = {
  enabled: () => true,
  run: async ({ viewer }, { program }) => {
    const runtime = getPlcRuntime();
    const programs = runtime?.programs() ?? [];
    const probe = programs.length > 0 ? runtime!.program(programs[0].path) ?? runtime!.program(programs[0].name) : getPlcControl();
    if (!runtime || !probe || typeof probe.chainStatus !== 'function') throw new CommandError(PLC_CHAIN_UNAVAILABLE, undefined, 'unavailable');
    let wanted = programs;
    if (program) {
      const lower = program.toLowerCase();
      wanted = programs.filter((p) => p.path === program || p.name.toLowerCase() === lower);
      if (wanted.length === 0) throw new CommandError(`unknown PLC program '${program}'`, { programs: programs.map((p) => p.name) }, 'disabled');
    }
    const mode = viewer?.connectionMode?.state;
    const external = mode?.takeover === true || mode?.source === 'interface';
    const store = (viewer?.signalStore ?? null) as CouplingStore | null;
    // The external sources this answer actually read from (for the observation book).
    const sources = new Set<string>();
    const query: PlcChainQuery = external ? {
      external: {
        // A value counts only when an active, synchronised external source
        // feeds the signal AND a value was really written to it — never a
        // registered default or a local value left behind (G3).
        read: (signal) => {
          const keys = activeProviderKeys(store, signal);
          if (!store || keys.length === 0 || store.getLastUpdateTs(signal) === undefined) return undefined;
          for (const k of keys) sources.add(k);
          return store.get(signal);
        },
        coupled: (signal) => activeProviderKeys(store, signal).length > 0,
      },
    } : {};
    const now = Date.now();
    const statuses = wanted.map((p) => {
      const ctl = runtime.program(p.path) ?? runtime.program(p.name);
      return { p, status: ctl?.chainStatus ? ctl.chainStatus(query) : null };
    });
    let book: ObservationBook | null = null;
    if (external && viewer) {
      const v = viewer as unknown as { documentOpenId?: unknown; currentModelRoot?: unknown; simulationResetSeq?: unknown };
      const source = [...sources].sort().join('\u0001');
      const prev = observationBooks.get(viewer);
      book = prev && prev.openId === v.documentOpenId && prev.root === v.currentModelRoot
        && prev.resetSeq === v.simulationResetSeq && prev.source === source
        ? prev
        : { openId: v.documentOpenId, root: v.currentModelRoot, resetSeq: v.simulationResetSeq, source, entries: new Map() };
    } else if (viewer) {
      observationBooks.delete(viewer);
    }
    const kept = new Map<string, { step: number | 'unknown'; since: number }>();
    const out = statuses.map(({ p, status }) => {
      if (!status) return { program: p.name, path: p.path, error: 'unavailable' };
      if (book) {
        for (const chain of status.chains) {
          const key = `${p.path}\u0000${chain.stepVar}`;
          const seen = book.entries.get(key);
          const entry = seen && seen.step === chain.step ? seen : { step: chain.step, since: now };
          kept.set(key, entry);
          chain.dwellSince = 'observation';
          chain.dwellSec = chain.step === 'unknown' ? null : +((now - entry.since) / 1000).toFixed(3);
        }
      }
      return { program: p.name, path: p.path, state: p.state, ...status, ...(external ? { sourceVerified: false } : {}) };
    });
    if (book && viewer) {
      book.entries = kept;
      observationBooks.set(viewer, book);
    }
    return { plc: external ? 'external' : 'internal', programs: out };
  },
};
