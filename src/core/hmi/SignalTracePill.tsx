// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * SignalTracePill — `toolbar-status` indicator while a signal trace records
 * (plan-2467): "Signal trace · 3 signals · 42 s". Renders nothing while no
 * trace runs. A click stops every running trace through the command registry
 * (`signal.trace.stop`, contract-commands-mcp 2) — the same path an AI uses.
 *
 * Loaded on the first `signal.trace.start` (dynamic import in
 * `signal-trace-commands.ts`), never at startup (contract-ui-surfaces 10).
 */

import { useEffect, useReducer, useSyncExternalStore } from 'react';
import { FiberManualRecord } from '@mui/icons-material';
import type { UISlotEntry, UISlotProps } from '../rv-ui-plugin';
import { ActionGroupPill, ActionSegment } from './action-group';
import { ERROR, FS, ICON_SIZE } from './shared-sx';
import { commandRegistry } from './rv-command-registry';
import { traceBookFor, type TraceHost, type TraceSummary } from '../engine/rv-signal-trace';

/** Pill label for the running traces. */
export function signalTracePillLabel(active: readonly TraceSummary[]): string {
  const signals = new Set(active.flatMap((t) => t.signals)).size;
  const remaining = Math.max(0, ...active.map((t) => t.remainingSec ?? 0));
  return `Signal trace · ${signals} signal${signals === 1 ? '' : 's'} · ${remaining} s`;
}

export function SignalTracePill({ viewer }: UISlotProps) {
  const book = traceBookFor(viewer as unknown as TraceHost);
  useSyncExternalStore((cb) => book.subscribe(cb), () => book.version);
  const active = book.active();
  const [, tick] = useReducer((n: number) => n + 1, 0);
  const running = active.length > 0;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (!running) return null;
  const label = signalTracePillLabel(active);
  const names = [...new Set(active.flatMap((t) => t.signals))];
  return (
    <ActionGroupPill data-testid="signal-trace-pill" sx={{ height: { xs: 32, sm: 24 } }}>
      <ActionSegment
        title={`Recording value changes of: ${names.join(', ')}. Click to stop.`}
        icon={<FiberManualRecord sx={{ fontSize: ICON_SIZE.xs, color: ERROR }} />}
        label={label}
        sx={{ fontSize: FS.body }}
        onClick={() => { void commandRegistry.execute('signal.trace.stop', {}, { origin: 'ui', viewer }); }}
        buttonProps={{ 'aria-label': `${label}. Stop signal trace` }}
      />
    </ActionGroupPill>
  );
}

/** UI registration — added to `viewer.uiRegistry` on the first trace start. */
export const SIGNAL_TRACE_UI: { id: string; slots: UISlotEntry[] } = {
  id: 'signal-trace',
  slots: [{
    slot: 'toolbar-status',
    component: SignalTracePill,
    order: 40,
    visibilityRule: { hiddenIn: ['kiosk'] },
  }],
};
