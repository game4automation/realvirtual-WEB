// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * ComponentStatsBody.tsx -- "Components" section of the statistics hub (continuous mode).
 *
 * Draws the same stacked state chart as the DES statistics (`StateStackChart`), fed from
 * the rows of `viewer.statisticsManager`: the state shares of each row's `StateStatistics`
 * snapshot. Shown only without an active DES runner (the DES section "Material flow" reads
 * the same rows through the runner, so showing both would double them). Refreshes on a
 * timer while the hub tab is active; row add/remove refreshes at once.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Box } from '@mui/material';
import type { StatsSectionBodyProps } from './rv-stats-registry';
import { StateStackChart } from './StateStackChart';
import { stateStackEntries, type StackEntry, type StackRowBase } from './state-stack';

/** One chart column of the continuous statistics. */
interface ComponentRow extends StackRowBase {
  /** Share (0..100 %) per state name. */
  values: Record<string, number>;
}

const NO_KIND = 'component';

function collect(viewer: StatsSectionBodyProps['viewer'], hidden: ReadonlySet<string>) {
  const mgr = viewer.statisticsManager;
  const kinds: string[] = [];
  const rows: ComponentRow[] = [];
  for (const [path, stats] of mgr.entries()) {
    const kind = mgr.kindOf(path) || NO_KIND;
    if (!kinds.includes(kind)) kinds.push(kind);
    if (hidden.has(kind)) continue;
    const values: Record<string, number> = {};
    for (const [name, s] of Object.entries(stats.getSnapshot().states)) values[name] = s.percent;
    rows.push({ path, name: path.split('/').pop() ?? path, kind, values });
  }
  return { rows, kinds };
}

export function ComponentStatsBody({ viewer, active }: StatsSectionBodyProps) {
  const [hiddenKinds, setHiddenKinds] = useState<ReadonlySet<string>>(() => new Set());
  const [rowsVersion, setRowsVersion] = useState(0);
  // The state names seen so far: the legend follows the data, in stack order.
  const namesRef = useRef<Set<string>>(new Set());

  // Row add/remove refreshes the chart at once (the chart's own timer covers the values).
  useEffect(() => viewer.statisticsManager.onRowsChanged(() => setRowsVersion((v) => v + 1)), [viewer]);

  const collectRows = useCallback((hidden: ReadonlySet<string>) => {
    const out = collect(viewer, hidden);
    for (const r of out.rows) for (const n of Object.keys(r.values)) namesRef.current.add(n);
    return out;
  }, [viewer]);
  const entries = useCallback((): StackEntry<ComponentRow>[] =>
    stateStackEntries<ComponentRow>(namesRef.current, (r, n) => r.values[n] ?? 0), []);

  const toggleKind = useCallback((kind: string) => {
    setHiddenKinds((prev) => {
      const next = new Set(prev);
      if (next.has(kind)) next.delete(kind); else next.add(kind);
      return next;
    });
  }, []);

  // Hovering a column highlights the node in 3D, a click selects it (like a 3D click).
  const onHover = useCallback((row: ComponentRow | null) => {
    const node = row ? viewer.registry?.getNode(row.path) : null;
    if (node) viewer.highlighter.highlight(node, false); else viewer.highlighter.clear();
  }, [viewer]);
  const ownSelection = useRef<string | null>(null);
  const onSelect = useCallback((row: ComponentRow) => {
    viewer.selectionManager.select(row.path);
    ownSelection.current = row.path;
  }, [viewer]);
  const onDeactivate = useCallback(() => {
    viewer.highlighter.clear();
    const cur = viewer.selectionManager.selectedPaths;
    if (ownSelection.current !== null && cur.length === 1 && cur[0] === ownSelection.current) viewer.selectionManager.clear();
    ownSelection.current = null;
  }, [viewer]);

  return (
    <Box data-testid="component-stats" sx={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <StateStackChart<ComponentRow>
        active={active}
        entries={entries}
        collect={collectRows}
        hiddenKinds={hiddenKinds}
        onToggleKind={toggleKind}
        onHover={onHover}
        onSelect={onSelect}
        onDeactivate={onDeactivate}
        refreshToken={rowsVersion}
      />
    </Box>
  );
}
