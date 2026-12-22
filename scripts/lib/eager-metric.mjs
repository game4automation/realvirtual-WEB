// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** The ratchet and measuring CLIs share this choice; the pin counts .mjs modules and eager-glob files since plan-2656 P3 (Thomas D4, 05.12.2026). */
export const PIN_METRIC = 'full';

export function eagerMetric(value = PIN_METRIC) {
  if (value !== 'pin' && value !== 'full') throw new Error('Metric must be pin or full');
  return value;
}
