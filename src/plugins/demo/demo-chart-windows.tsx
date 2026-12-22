// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The four demo KPI chart windows (OEE, Parts, Cycle time, Energy) in the panel
 * registry (plan-2578 fix 5, ui-surfaces W2/W11, commands-mcp 2).
 *
 * Two features show them: the demo HMI (its KPI cards are the toggles) and the
 * kiosk tour (`t.chart(kind)`). Both used to keep their own open state, so the
 * same window had two owners and no opener. Now each chart is ONE store-backed
 * window: its open flag lives here, its opener is registered while at least one
 * of the two features is active (ref-counted, released on deactivate and
 * dispose — plugins 4), and every trigger is `ui.panel.*`. The charts render
 * once, by the first mounted host, so a demo model in kiosk mode never paints a
 * chart twice under one `panelId`.
 */

import { useEffect, useMemo, useSyncExternalStore, type ComponentType } from 'react';
import { createWindowFlag, registerFlagWindow, type RegisteredWindowRef, type WindowFlag } from '../../core/hmi/register-window';
import { createStore } from '../../core/hmi/create-store';
import type { ChartKind } from '../kiosk-tour-types';
import { OeeChart } from './OeeChart';
import { PartsChart } from './PartsChart';
import { CycleTimeChart } from './CycleTimeChart';
import { EnergyChart } from './EnergyChart';

interface DemoChartWindow {
  panelId: string; title: string; flag: WindowFlag;
  Chart: ComponentType<{ open: boolean; registeredWindow: RegisteredWindowRef }>;
}
const chart = (panelId: string, title: string, Chart: DemoChartWindow['Chart']): DemoChartWindow =>
  ({ panelId, title, Chart, flag: createWindowFlag() });

/** The chart windows by kind; `panelId` = the chart's FloatingPanel id. */
export const DEMO_CHART_WINDOWS: Record<ChartKind, DemoChartWindow> = {
  oee: chart('demo-oee', 'OEE', OeeChart),
  parts: chart('demo-parts', 'Parts per hour', PartsChart),
  cycleTime: chart('demo-cycle-time', 'Cycle time', CycleTimeChart),
  energy: chart('demo-energy', 'Energy', EnergyChart),
};
const KINDS = Object.keys(DEMO_CHART_WINDOWS) as ChartKind[];

let owners = 0;
let releaseOpeners: (() => void) | null = null;

/**
 * A feature that shows the charts takes the openers; the returned release gives
 * them back. The last release closes the charts and unregisters them.
 */
export function acquireDemoChartWindows(): () => void {
  if (owners++ === 0) {
    const offs = KINDS.map(k => { const w = DEMO_CHART_WINDOWS[k]; return registerFlagWindow(w.panelId, 'tool', w.title, w.flag); });
    releaseOpeners = () => { for (const off of offs) off(); };
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--owners > 0) return;
    for (const k of KINDS) DEMO_CHART_WINDOWS[k].flag.set(false);
    releaseOpeners?.();
    releaseOpeners = null;
  };
}

// The first mounted host renders the charts; the others render nothing.
const hosts = createStore<readonly symbol[]>([]);

function ChartWindow({ kind }: { kind: ChartKind }) {
  const { panelId, flag, Chart } = DEMO_CHART_WINDOWS[kind];
  const open = useSyncExternalStore(flag.subscribe, flag.get);
  const ref = useMemo(() => ({ panelId }), [panelId]);
  return <Chart open={open} registeredWindow={ref} />;
}

/** The four chart windows; their X and Escape are `ui.panel.close` (FloatingPanel `registeredWindow`). */
export function DemoChartWindows() {
  const id = useMemo(() => Symbol('demo-chart-host'), []);
  useEffect(() => {
    hosts.set(list => [...list, id]);
    return () => hosts.set(list => list.filter(h => h !== id));
  }, [id]);
  const first = useSyncExternalStore(hosts.subscribe, () => hosts.getSnapshot()[0] === id);
  if (!first) return null;
  return <>{KINDS.map(k => <ChartWindow key={k} kind={k} />)}</>;
}
