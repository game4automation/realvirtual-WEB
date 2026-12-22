// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Core shell for statistics contributed by independently loaded features. */
import { lazy, Suspense, useSyncExternalStore } from 'react';
import type { RVViewerPlugin } from '../rv-plugin';
import type { RVViewer } from '../rv-viewer';
import type { StatsSectionBodyProps } from './rv-stats-registry';
import type { UISlotEntry, UISlotProps } from '../rv-ui-plugin';
import { TOOL_GROUP } from '../hmi/button-panel-sections';
import { StatsHubButton } from './StatsHubButton';
import { isStatsHubOpen, subscribeStatsHub } from './stats-hub-store';

// The window (MUI Tabs + Table) stays out of the entry chunk: only the button,
// the registry and the store are boot code. The chunk loads on the first open;
// a plain `open &&` gate is right here — the window holds no state worth keeping
// across a close (preferences live in the store), and unmounting stops its timers.
const StatsHubWindow = lazy(() => import('./StatsHubWindow').then(m => ({ default: m.StatsHubWindow })));

// "Components" section (continuous rows of the statistics manager): its Body stays a lazy chunk too.
const ComponentStatsBody = lazy(() => import('./ComponentStatsBody').then(m => ({ default: m.ComponentStatsBody })));
function LazyComponentStatsBody(props: StatsSectionBodyProps) {
  return <Suspense fallback={null}><ComponentStatsBody {...props} /></Suspense>;
}

function StatsHubWindowShell(props: UISlotProps) {
  const open = useSyncExternalStore(subscribeStatsHub, isStatsHubOpen);
  if (!open) return null;
  return <Suspense fallback={null}><StatsHubWindow {...props} /></Suspense>;
}

export class StatsHubPlugin implements RVViewerPlugin {
  readonly id = 'stats-hub';
  readonly core = true;
  private unregisterComponents: (() => void) | null = null;

  /** Registers the continuous "Components" section; hidden while a DES runner is active. */
  init(viewer: RVViewer): void {
    if (this.unregisterComponents) return;
    const mgr = viewer.statisticsManager;
    this.unregisterComponents = viewer.stats.register({
      id: 'components.states', title: 'Components', order: 20,
      description: 'State shares of components fed by the running simulation (continuous mode).',
      isAvailable: () => mgr.size > 0 && viewer.simulationKernel?.mode !== 'des',
      subscribe: (notify) => {
        const offRows = mgr.onRowsChanged(notify);
        const offEvents = ['mode-changed', 'model-cleared', 'simulation-mode-changed'].map(e => viewer.on(e, notify));
        return () => { offRows(); for (const off of offEvents) off(); };
      },
      Body: LazyComponentStatsBody,
    });
  }

  dispose(): void {
    this.unregisterComponents?.();
    this.unregisterComponents = null;
  }
  readonly slots: UISlotEntry[] = [
    { slot: 'button-group', component: StatsHubButton, order: 50, group: TOOL_GROUP.analysis, visibilityRule: {} },
    { slot: 'overlay', component: StatsHubWindowShell, order: 50, visibilityRule: {} },
  ];
}
