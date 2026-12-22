// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Usages of the signal usage index by LOCATION (plan-2737): every usage whose carrier lies at or below a node
 * path. Carrier = the using node (`nodePath`), for PLC programs the program node (`plcProgramPath`). Kept out of
 * `rv-signal-usage-index.ts` so the startup graph does not carry it; callers load it on demand. Cached per built
 * index object, so a rebuilt (invalidated) index starts a fresh cache.
 */

import type { SignalUsage, SignalUsageIndex } from './rv-signal-usage-index';

const caches = new WeakMap<SignalUsageIndex, Map<string, readonly SignalUsage[]>>();

/** The carrier path of one usage, or undefined when it has no location. */
export function usageCarrier(usage: SignalUsage): string | undefined {
  return usage.kind === 'plc-program' ? usage.plcProgramPath : usage.nodePath;
}

/** Usages whose carrier is `prefix` or a descendant of it ("A/B" matches "A/B" and "A/B/…", not "A/BC"). */
export function usagesUnder(index: SignalUsageIndex, prefix: string): readonly SignalUsage[] {
  let cache = caches.get(index);
  if (!cache) { cache = new Map(); caches.set(index, cache); }
  const cached = cache.get(prefix);
  if (cached) return cached;
  const usages: SignalUsage[] = [];
  for (const name of index.names()) for (const usage of index.get(name)) {
    const carrier = usageCarrier(usage);
    if (carrier !== undefined && (prefix === '' || carrier === prefix || carrier.startsWith(`${prefix}/`))) usages.push(usage);
  }
  cache.set(prefix, usages);
  return usages;
}
