// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * debug-commands — switch the rv-debug categories at runtime (plan-2467).
 *
 * | Command               | Door          | Class |
 * |-----------------------|---------------|-------|
 * | `debug.setCategories` | `web_execute` | edit  |
 * | `debug.categories`    | `web_query`   | read  |
 *
 * Categories decide which guarded log lines are produced and what reaches the
 * browser console; the AI reads the result with `web_logs`. Setting them
 * changes nothing in the model and writes no signal: a runtime command — no
 * history step, never a macro line (contract-commands-mcp 3 / 6). Nothing is
 * persisted; `durationSec` puts the previous state back on its own.
 */

import type { CommandDescriptor, CommandImpl } from './rv-command-registry';
import {
  disableDebug,
  enableDebug,
  isDebugEnabled,
  isVerboseEnabled,
  LOG_CATEGORIES,
  setVerbose,
  type DebugCategory,
} from '../engine/rv-debug';

/** Longest auto-revert window, seconds. */
export const DEBUG_MAX_DURATION_SEC = 3600;

/**
 * Every category the command accepts: the debug categories without `system`.
 * Built here from the existing rv-debug API so the eager logging module does not grow.
 */
export const DEBUG_CATEGORIES: readonly DebugCategory[] = LOG_CATEGORIES.filter((c): c is DebugCategory => c !== 'system');

/** The active categories, in {@link DEBUG_CATEGORIES} order. */
export function getDebugCategories(): DebugCategory[] {
  return DEBUG_CATEGORIES.filter((c) => isDebugEnabled(c));
}

/** Replaces the active categories and, when given, the verbose modifier. Runtime only, nothing is persisted. */
export function setDebugCategories(categories: readonly DebugCategory[], verbose?: boolean): void {
  const wanted = new Set(categories);
  for (const c of DEBUG_CATEGORIES) (wanted.has(c) ? enableDebug : disableDebug)(c);
  if (verbose !== undefined) setVerbose(verbose);
}

interface DebugState { categories: DebugCategory[]; verbose: boolean }

const snapshot = (): DebugState => ({ categories: getDebugCategories(), verbose: isVerboseEnabled() });

/** The pending auto-revert (module state, like the categories themselves). */
let revert: { timer: ReturnType<typeof setTimeout>; to: DebugState; at: number } | null = null;

function cancelRevert(): void {
  if (revert) clearTimeout(revert.timer);
  revert = null;
}

function stateResult(previous?: DebugState) {
  const now = snapshot();
  return {
    categories: now.categories,
    verbose: now.verbose,
    ...(previous ? { previous } : {}),
    ...(revert ? { revertsInSec: Math.max(0, Math.ceil((revert.at - Date.now()) / 1000)), revertsTo: revert.to } : {}),
    available: [...DEBUG_CATEGORIES],
  };
}

type SetArgs = { categories: DebugCategory[] | 'none' | 'all'; verbose?: boolean; durationSec?: number };

const setCategories: CommandImpl<SetArgs, unknown> = {
  enabled: (_ctx, args) => {
    const c = args?.categories;
    if (c !== 'none' && c !== 'all' && !Array.isArray(c)) return { reason: 'categories must be a list of debug categories, "all" or "none".' };
    if (Array.isArray(c)) {
      const bad = c.filter((x) => !DEBUG_CATEGORIES.includes(x));
      if (bad.length) return { reason: `Unknown debug categories: ${bad.join(', ')}.`, details: { available: [...DEBUG_CATEGORIES] } };
    }
    if (args.verbose !== undefined && typeof args.verbose !== 'boolean') return { reason: 'verbose must be true or false.' };
    const d = args.durationSec;
    if (d !== undefined && (typeof d !== 'number' || !(d > 0) || d > DEBUG_MAX_DURATION_SEC)) return { reason: `durationSec must be greater than 0 and at most ${DEBUG_MAX_DURATION_SEC}.` };
    return true;
  },
  run: (_ctx, { categories, verbose, durationSec }) => {
    // A pending revert keeps its target (the state before the first timed call);
    // a new call replaces only its timer, so nested timed calls still end clean.
    const previous = snapshot();
    const target = revert?.to ?? previous;
    cancelRevert();
    const list = categories === 'none' ? [] : categories === 'all' ? [...DEBUG_CATEGORIES] : categories;
    setDebugCategories(list, verbose);
    if (durationSec !== undefined) {
      revert = {
        to: target,
        at: Date.now() + durationSec * 1000,
        timer: setTimeout(() => { revert = null; setDebugCategories(target.categories, target.verbose); }, durationSec * 1000),
      };
    }
    return stateResult(previous);
  },
};

const getCategories: CommandImpl<Record<string, never>, unknown> = {
  enabled: () => true,
  run: () => stateResult(),
};

/** The descriptors (testable seam: no registry side effect). */
export function createDebugCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  const set = setCategories as CommandImpl<never, unknown>;
  const get = getCategories as CommandImpl<never, unknown>;
  return [
    {
      id: 'debug.setCategories', label: 'Set debug categories', readOnly: false, toolClass: 'edit',
      scope: 'none', available: true, unavailableReason: 'Not available',
      argsSchema: { categories: 'string[]', verbose: 'boolean', durationSec: 'number' },
      eagerImpl: set, impl: () => Promise.resolve(set),
    },
    {
      id: 'debug.categories', label: 'debug.categories', readOnly: true,
      scope: 'none', available: true, unavailableReason: 'Not available',
      argsSchema: {}, eagerImpl: get, impl: () => Promise.resolve(get),
    },
  ];
}

/** @internal Tests: drop a pending revert without applying it. */
export function _resetDebugCommandState(): void {
  cancelRevert();
}
