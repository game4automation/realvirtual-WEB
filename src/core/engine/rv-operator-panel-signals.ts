// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Boolean signal names only: shared by the synchronous usage/rename path and lazy controller. */
import type { Condition, OperatorPanelConfig, PanelLampConfig } from '../hmi/operator-devices/operator-panel-model';

function conditionSignals(c: Condition, out: Set<string>): void {
  if ('signal' in c) out.add(c.signal);
  else if ('all' in c) c.all.forEach((x) => conditionSignals(x, out));
  else if ('any' in c) c.any.forEach((x) => conditionSignals(x, out));
  else conditionSignals(c.not, out);
}

/** Every signal the panel reads or writes, each once. */
export function operatorPanelSignals(config: OperatorPanelConfig): string[] {
  const out = new Set<string>();
  const lamp = (l?: PanelLampConfig) => {
    if (!l) return;
    out.add(l.signal);
    if (l.flashWhen) conditionSignals(l.flashWhen, out);
  };
  for (const s of config.selectors) { out.add(s.signal); lamp(s.lamp); }
  for (const b of config.buttons) { if (b.signal) out.add(b.signal); lamp(b.lamp); }
  for (const t of config.stackLight) out.add(t.signal);
  for (const e of config.estops) { out.add(e.signal); lamp(e.lamp); }
  for (const c of config.chips ?? []) conditionSignals(c.when, out);
  for (const r of config.status) if (r.when) conditionSignals(r.when, out);
  return [...out];
}

