// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Runtime configuration derived from the root component fields.
import type { PalletYardConfig } from './layout';
import { DEFAULT_RATIOS, type YardComposition } from './yard-compose';
import { readYardFields, readYardStationFields } from './yard-fields';

const SLOTS_PER_MODULE = DEFAULT_RATIOS.slots;

/** Interval (s) of a load in Pal/h; 0 → `Infinity` (disabled). */
export function intervalOfRate(rate: number): number {
  return rate > 0 ? 3600 / rate : Infinity;
}

/**
 * The runtime configuration of the yard at the committed values: a deep copy of
 * `yard.config` with the stations that are switched off (and the floor slots
 * beyond `SlotsPerModule` of each module) dropped, phases / pause
 * offsets / start SOC kept per station, per-output intervals from the loads,
 * the pause plan and the battery thresholds. A copy the runtime may mutate for
 * live changes — never the composition itself. Root scalars and station values use
 * only component fields or their schema defaults.
 */
export function derivePalletYardConfig(
  yard: Pick<YardComposition, 'config'>,
  fields: Readonly<Record<string, unknown>> = {},
): PalletYardConfig {
  const root = readYardFields(fields);
  const base = yard.config;
  const cfg: PalletYardConfig = structuredClone(base) as PalletYardConfig;
  const stations = readYardStationFields({ stations: base.stations }, fields);
  const picks = base.stations.filter((s) => s.kind === 'pick');
  const drops = base.stations.filter((s) => s.kind === 'drop');
  const buffers = base.stations.filter((s) => s.kind === 'buffer');
  const slotsPerModule = root.SlotsPerModule;
  const activeBuffer = new Set(buffers.filter((s) => {
    const n = Number(s.id.slice(1));                      // P<k>, 1-based, module-major
    return ((n - 1) % SLOTS_PER_MODULE) < slotsPerModule;
  }).map((s) => s.id));
  const isActive = (id: string): boolean => stations[`StationActive.${id}`] !== false;
  cfg.stations = cfg.stations.filter((s) => {
    if (s.kind === 'pick' || s.kind === 'drop') return isActive(s.id);
    if (s.kind === 'buffer') return activeBuffer.has(s.id);
    return true;
  });
  // Per-station values stay with their station when others are switched off.
  const keptPicks = picks.map((s, i) => ({ s, i })).filter(({ s }) => isActive(s.id));
  const keptDrops = drops.map((s, i) => ({ s, i })).filter(({ s }) => isActive(s.id));
  cfg.production.phaseSec = keptPicks.map(({ i }) => base.production.phaseSec[i] ?? 0);
  cfg.production.intervalPerOutput = keptPicks.map(({ s }) => intervalOfRate(stations[`StationRatePerHour.${s.id}`] as number));
  cfg.shippingPauses.offsetSec = keptDrops.map(({ i }) => base.shippingPauses.offsetSec[i] ?? 0);
  cfg.shippingPauses.everySec = root.ShippingEverySec;
  cfg.shippingPauses.durationSec = root.ShippingDurationSec;
  cfg.battery.threshold = root.BatteryThreshold;
  cfg.battery.target = root.BatteryTarget;
  return cfg;
}
