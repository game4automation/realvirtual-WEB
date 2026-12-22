// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * DESStatsChart.tsx -- DES utilization body for the statistics hub.
 *
 * Feeds the shared `StateStackChart` (core/stats) from the live `DESRunner`: one
 * vertical STACKED utilization column per component (Working / Charging / Setup /
 * Blocked / Empty / Failure …, `DES_STATE_STACK`, then registered states), sorted by
 * MATERIAL FLOW (sources left) and filterable by component type. Hovering a column
 * HIGHLIGHTS the matching object in the 3D scene (and clears on mouse-out), a click
 * selects it, so the chart and the twin are linked. This file keeps everything that is
 * DES-specific (runner, gizmo badges, recording target, filter store); the chart itself
 * is shared with the continuous statistics.
 */

import { useEffect, useRef, useCallback, useSyncExternalStore } from 'react';
import type { StatsSectionBodyProps } from '../../../core/stats/rv-stats-registry';
import { StateStackChart } from '../../../core/stats/StateStackChart';
import { buildStackSeriesFrom, type StackEntry } from '../../../core/stats/state-stack';
import { getActiveDesRunner, desComponentsOf } from './des-active-runner';
// The stack stays the source of the built-in series (keys on the row);
// registered states (plan-644 D8) follow it through the registry.
import {
  DES_STATE_STACK as STATES,
  desHmiExtensionsVersion,
  desStateLabel,
  desStatePercent,
  registeredDesStates,
  subscribeDesHmiExtensions,
} from './des-stat-colors';
import { getDesStatsGizmos, peekDesStatsGizmos } from './des-stats-gizmos';
import { desStatsHiddenKindsStore, setDesStatsHiddenKinds, toggleDesStatsHiddenKind } from '../../sim-controller/des-stats-window-store';
import { kindOf, sortByMaterialFlow } from '../des-flow-order';

/** One chart column (exported for the stack tests). */
export interface DESStatsRow {
  path: string;
  name: string;
  kind: string;
  workingPercent: number;
  chargingPercent: number;
  transportPercent: number;
  slowedPercent: number;
  stoppedPercent: number;
  setupPercent: number;
  blockedPercent: number;
  emptyPercent: number;
  failurePercent: number;
  outputPerHour: number;
  totalProcessed: number;
  currentState: string;
  /** Shares of the registered (non-stack) states by name (plan-644); absent → 0. */
  states?: Record<string, number>;
}
type Row = DESStatsRow;

/** Series / legend entries: the stack, then the registered states (plan-644 D8). */
function stackEntries(): StackEntry<DESStatsRow>[] {
  return [
    ...STATES.map((s) => ({ label: s.label, color: s.color, value: (r: DESStatsRow) => r[s.key] as number })),
    ...registeredDesStates().map((s) => ({
      label: desStateLabel(s.name), color: s.color, value: (r: DESStatsRow) => r.states?.[s.name] ?? 0,
    })),
  ];
}

/** One stacked bar series per `DES_STATE_STACK` entry, in stack order, then one per registered state. */
export function buildStackSeries(rows: ReadonlyArray<DESStatsRow>) {
  return buildStackSeriesFrom(stackEntries(), rows);
}

export interface DESUtilizationBodyProps extends StatsSectionBodyProps {
  /** Optional selection highlighter — overrides the default per-mesh
   *  `highlighter.highlightSelection`. A model plugin whose components are
   *  mesh-heavy can supply a cheaper visual (e.g. a translucent bounding volume).
   *  Called with the selected node, or null to clear. */
  selectNode?: (node: import('three').Object3D | null) => void;
}

/** Shares of the registered states for one component (undefined without registrations). */
function extraStates(c: Parameters<typeof desStatePercent>[0]): Record<string, number> | undefined {
  const reg = registeredDesStates();
  if (reg.length === 0) return undefined;
  const out: Record<string, number> = {};
  for (const s of reg) out[s.name] = desStatePercent(c, s.name);
  return out;
}

function tooltipExtra(r: Row): string {
  return `<br/>Output: ${r.outputPerHour.toFixed(0)}/h &nbsp; Total: ${r.totalProcessed}`;
}

export function DESUtilizationBody({ viewer, active, selectNode }: DESUtilizationBodyProps) {
  // A state registered after the mount rebuilds the series at once (plan-644, SOL R2 #3).
  const extVersion = useSyncExternalStore(subscribeDesHmiExtensions, desHmiExtensionsVersion);
  // Active type filter — empty set means "all" (default: everything shown).
  const hiddenKinds = useSyncExternalStore(desStatsHiddenKindsStore.subscribe, desStatsHiddenKindsStore.getSnapshot);
  // Filters retain their existing lifetime: reset when the body unmounts.
  useEffect(() => () => setDesStatsHiddenKinds([]), []);

  // Hovering a bar HIGHLIGHTS the 3D object AND shows its in-scene stats badge
  // (transient — even when the global badge toggle is off). Clears on mouse-out.
  const hoverRow = useCallback((row: Row | null) => {
    if (!row) {
      viewer.highlighter.clear();
      peekDesStatsGizmos(viewer)?.setTransient(null);
      return;
    }
    const node = viewer.registry?.getNode(row.path);
    if (node) viewer.highlighter.highlight(node, false); else viewer.highlighter.clear();
    getDesStatsGizmos(viewer).setTransient(row.path);
  }, [viewer]);

  // Clicking a bar SELECTS the component in 3D (persistent selection highlight)
  // and keeps its in-scene badge shown until another bar is clicked / window closes.
  // plan-2030 F2: the default goes through the viewer's SelectionManager (like a 3D click:
  // inspector, follow/sit); `selectNode` stays an override. `ownSelection` remembers the path
  // THIS chart selected so closing the window never clears a foreign selection.
  const ownSelection = useRef<string | null>(null);
  /** True only while the chart itself calls select() — see the subscription below. */
  const selfChanging = useRef(false);
  // Ownership ends on ANY selection change the chart did not cause (A chart -> B viewer ->
  // A viewer must leave A to the viewer on close).
  useEffect(() => {
    const sm = viewer.selectionManager;
    if (!sm?.subscribe) return;
    return sm.subscribe(() => { if (!selfChanging.current) ownSelection.current = null; });
  }, [viewer]);
  const selectRow = useCallback((row: Row) => {
    if (selectNode) {
      selectNode(viewer.registry?.getNode(row.path) ?? null);
    } else {
      selfChanging.current = true;
      try { viewer.selectionManager.select(row.path); } finally { selfChanging.current = false; }
      ownSelection.current = row.path;
    }
    getDesStatsGizmos(viewer).setSelected(row.path);
  }, [viewer, selectNode]);

  // Clear hover/highlight, transient + persistent badge + 3D selection on close.
  const deactivate = useCallback(() => {
    hoverRow(null);
    if (selectNode) {
      selectNode(null);
    } else {
      const own = ownSelection.current;
      const cur = viewer.selectionManager.selectedPaths;
      if (own !== null && cur.length === 1 && cur[0] === own) viewer.selectionManager.clear();
    }
    ownSelection.current = null;
    peekDesStatsGizmos(viewer)?.setSelected(null);
  }, [viewer, selectNode, hoverRow]);

  // Rows from the runner: sorted by flow, filtered by kind (hidden kinds are not even read).
  const collect = useCallback((hidden: ReadonlySet<string>) => {
    const runner = getActiveDesRunner(viewer);
    const comps = sortByMaterialFlow(runner ? desComponentsOf(runner) : []);
    const kinds = Array.from(new Set(comps.map(kindOf)));
    const rows: Row[] = comps
      .filter((c) => !hidden.has(kindOf(c)))
      .map((c) => {
        const s = c.getStatistics();
        return {
          path: c.path,
          name: (c as { displayName?: string }).displayName ?? c.path.split('/').pop() ?? c.path,
          kind: kindOf(c),
          workingPercent: s.workingPercent,
          chargingPercent: s.chargingPercent ?? 0,
          transportPercent: s.transportPercent ?? 0,
          slowedPercent: s.slowedPercent ?? 0,
          stoppedPercent: s.stoppedPercent ?? 0,
          setupPercent: s.setupPercent,
          blockedPercent: s.blockedPercent,
          emptyPercent: s.emptyPercent,
          failurePercent: s.failurePercent,
          outputPerHour: s.outputPerHour,
          totalProcessed: s.totalProcessed,
          currentState: s.currentState,
          states: extraStates(c),
        };
      });
    return { rows, kinds };
  }, [viewer]);

  return (
    <StateStackChart<Row>
      active={active}
      entries={stackEntries}
      collect={collect}
      hiddenKinds={hiddenKinds}
      onToggleKind={toggleDesStatsHiddenKind}
      onHover={hoverRow}
      onSelect={selectRow}
      onDeactivate={deactivate}
      tooltipExtra={tooltipExtra}
      recordingTarget="des-stats-bar"
      refreshToken={extVersion}
    />
  );
}
