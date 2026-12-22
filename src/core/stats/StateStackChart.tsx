// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * StateStackChart.tsx -- the ONE state chart of the statistics hub.
 *
 * Vertical stacked columns (one per component, material-flow order left to right,
 * utilisation % stacked on the Y axis), a scrolling legend, an axis tooltip and a
 * filter chip per component type. Hovering a column highlights the node in 3D, a click
 * selects it. The chart knows nothing about where its rows come from: the DES body
 * (plugin) feeds it from the DES runner, the continuous "Components" body from
 * `viewer.statisticsManager`. Colours come from the state vocabulary (state-stack.ts).
 */

import { useState, useEffect, useRef, useMemo } from 'react';
import { Box, Chip, Stack, Typography } from '@mui/material';
import { useEChart } from '../../hooks/use-echart';
import { DARK_TEXT_STYLE, DARK_AXIS_LINE, DARK_AXIS_LABEL, DARK_SPLIT_LINE, DARK_TOOLTIP_BASE } from '../hmi/chart-theme';
import { registerRecordingTarget } from '../engine/rv-recording-targets';
import { FS_PX } from '../hmi/shared-sx';
import { buildStackSeriesFrom, type StackEntry, type StackRowBase } from './state-stack';

const REFRESH_MS = 500;

export interface StateStackChartProps<R extends StackRowBase> {
  /** Chart is shown (drives the refresh timer and the ECharts lifecycle). */
  active: boolean;
  /** Stack entries, read on every tick (a source may register states at runtime). */
  entries: () => StackEntry<R>[];
  /** Rows in display order without the hidden kinds, plus every kind present (for the chips). */
  collect: (hiddenKinds: ReadonlySet<string>) => { rows: R[]; kinds: string[] };
  /** Types currently hidden. */
  hiddenKinds: ReadonlySet<string>;
  onToggleKind: (kind: string) => void;
  /** Hover of a column (null on mouse-out). */
  onHover: (row: R | null) => void;
  /** Click on a column. */
  onSelect: (row: R) => void;
  /** The chart goes inactive or unmounts: clear hover/selection effects. */
  onDeactivate?: () => void;
  /** Extra tooltip HTML below the state lines. */
  tooltipExtra?: (row: R) => string;
  /** Registers the rendered columns as a recording target of this name. */
  recordingTarget?: string;
  /** Changing it re-runs the refresh at once (e.g. a registered state). */
  refreshToken?: number;
}

export function StateStackChart<R extends StackRowBase>(props: StateStackChartProps<R>) {
  const { active, hiddenKinds, onToggleKind, recordingTarget, refreshToken = 0 } = props;
  const [hasData, setHasData] = useState(false);
  const [kinds, setKinds] = useState<string[]>([]);

  // Latest props for the timer / chart handlers (no stale closures, no chart re-init).
  const propsRef = useRef(props);
  propsRef.current = props;
  const rowsRef = useRef<R[]>([]);
  const hiddenRef = useRef(hiddenKinds);
  hiddenRef.current = hiddenKinds;
  // Chart instance + legend signature the static options were last applied for.
  const staticApplied = useRef<{ chart: unknown; sig: string } | null>(null);

  const { containerRef, chartInstance } = useEChart({
    open: active,
    enableWindowResize: true,
    onInit: (chart) => {
      const rowOf = (p: unknown): R | undefined => {
        const d = (p as { dataIndex?: number }).dataIndex;
        return typeof d === 'number' ? rowsRef.current[d] : undefined;
      };
      chart.on('mouseover', (p: unknown) => { const r = rowOf(p); if (r) propsRef.current.onHover(r); });
      chart.on('mouseout', () => propsRef.current.onHover(null));
      chart.on('globalout', () => propsRef.current.onHover(null));
      chart.on('click', (p: unknown) => { const r = rowOf(p); if (r) propsRef.current.onSelect(r); });
    },
  });

  // Closing the hub unmounts its bodies; the shared hook only disposes on open=false.
  useEffect(() => () => {
    chartInstance.current?.dispose();
    chartInstance.current = null;
  }, [chartInstance]);

  // Resolve against the current chart ref so delayed initialization stays safe.
  useEffect(() => {
    if (!active || !recordingTarget) return;
    return registerRecordingTarget(recordingTarget, (key) => {
      const chart = chartInstance.current;
      const container = containerRef.current;
      if (!chart || chart.isDisposed() || !container || container.getClientRects().length === 0) return null;
      const rows = rowsRef.current;
      let index = rows.findIndex((row) => row.path === key);
      if (index < 0) index = rows.findIndex((row) => row.name === key);
      const row = rows[index];
      if (!row || hiddenRef.current.has(row.kind)) return null;
      // Read the rendered stack (including legend choices), not unrounded statistics.
      const option = chart.getOption() as {
        xAxis?: Array<{ type?: string; data?: string[] }>;
        yAxis?: Array<{ type?: string; data?: string[] }>;
        series?: Array<{ type?: string; name?: string; data?: number[] }>;
        legend?: Array<{ selected?: Record<string, boolean> }>;
      };
      const vertical = option.xAxis?.[0]?.type === 'category';
      const axis = vertical ? option.xAxis?.[0] : option.yAxis?.[0];
      if (axis?.type !== 'category' || axis.data?.[index] !== row.name) return null;
      const total = (option.series ?? []).reduce((sum, series) => {
        if (series.type !== 'bar' || option.legend?.some((legend) => legend.selected?.[series.name ?? ''] === false)) return sum;
        return sum + (series.data?.[index] ?? 0);
      }, 0);
      if (!Number.isFinite(total) || total <= 0) return null;
      // Numeric category index also disambiguates rows sharing the same display name.
      const x = chart.convertToPixel({ xAxisIndex: 0 }, vertical ? index : total / 2);
      const y = chart.convertToPixel({ yAxisIndex: 0 }, vertical ? total / 2 : index);
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return { x: rect.left + x, y: rect.top + y };
    });
  }, [active, recordingTarget, chartInstance, containerRef]);

  // Deactivate / unmount: the owner clears its hover + selection effects.
  useEffect(() => {
    if (!active) return;
    return () => propsRef.current.onDeactivate?.();
  }, [active]);

  // Periodic refresh: collect rows, push categories + series to the chart.
  useEffect(() => {
    if (!active) return;
    const update = () => {
      const chart = chartInstance.current;
      if (!chart) return;
      const { rows, kinds: present } = propsRef.current.collect(hiddenRef.current);
      setKinds((prev) => (prev.length === present.length && prev.every((k, i) => k === present[i]) ? prev : present));
      rowsRef.current = rows;

      const entries = propsRef.current.entries();
      const names = rows.map((r) => r.name);
      const series = buildStackSeriesFrom(entries, rows);
      setHasData(series.some((entry) => entry.data.some((value) => value > 0)));
      const legendData = entries.map((s) => s.label);
      const sig = entries.map((s) => `${s.label}|${s.color}`).join(';');
      const applied = staticApplied.current;
      if (applied?.chart !== chart) {
        // First tick of this chart instance: static parts once (tooltip, grid, axis styles).
        // They must NOT be re-set per tick, or an open axis tooltip disappears (plan-2030 F4).
        chart.setOption({
          backgroundColor: 'transparent',
          textStyle: DARK_TEXT_STYLE,
          // Vertical stacked columns: components on the X axis (material-flow order,
          // sources left → sinks right), utilization % stacked on the Y axis.
          grid: { left: 48, right: 12, top: 40, bottom: 8, containLabel: true },
          legend: {
            type: 'scroll', data: legendData, top: 0,
            textStyle: { color: 'rgba(255,255,255,0.55)', fontSize: 10 },
            itemWidth: 12, itemHeight: 8,
          },
          tooltip: {
            ...DARK_TOOLTIP_BASE, trigger: 'axis', axisPointer: { type: 'shadow' },
            formatter: (params: unknown) => {
              const arr = params as Array<{ dataIndex: number }>;
              const idx = arr[0]?.dataIndex; const r = rowsRef.current[idx];
              if (!r) return '';
              const line = propsRef.current.entries().map((s) => `${s.label}: ${s.value(r).toFixed(0)}%`).join('<br/>');
              const extra = propsRef.current.tooltipExtra?.(r) ?? '';
              return `<b>${r.name}</b> <span style="opacity:0.6">(${r.kind})</span><br/>${line}${extra}`;
            },
          },
          xAxis: {
            type: 'category', data: names,
            axisLine: DARK_AXIS_LINE, axisTick: { show: false },
            axisLabel: { ...DARK_AXIS_LABEL, rotate: 45, interval: 0, fontSize: FS_PX.micro },
          },
          yAxis: {
            type: 'value', max: 100,
            axisLine: DARK_AXIS_LINE, splitLine: DARK_SPLIT_LINE,
            axisLabel: { ...DARK_AXIS_LABEL, formatter: '{value}%', fontSize: FS_PX.micro },
          },
          series,
        }, { notMerge: true, lazyUpdate: true });
        staticApplied.current = { chart, sig };
        return;
      }
      if (applied.sig !== sig) {
        // The state set (or a colour) changed: legend + series set change together.
        chart.setOption({ legend: { data: legendData }, xAxis: { data: names }, series },
          { replaceMerge: ['series'], lazyUpdate: true });
        applied.sig = sig;
        return;
      }
      // Per tick: only categories + series data, merge mode.
      chart.setOption({ xAxis: { data: names }, series }, { lazyUpdate: true });
    };
    update();
    const id = setInterval(update, REFRESH_MS);
    return () => clearInterval(id);
  }, [active, chartInstance, refreshToken]);

  // Filter chips for each present kind (default all visible).
  const filterBar = useMemo(() => (
    <Stack role="group" aria-label="Component types" direction="row" spacing={0.5} flexWrap="wrap" useFlexGap sx={{ px: 1, pt: 0.75 }}>
      {kinds.map((k) => (
        <Chip
          key={k} label={k} size="small" aria-pressed={!hiddenKinds.has(k)}
          variant={hiddenKinds.has(k) ? 'outlined' : 'filled'}
          color={hiddenKinds.has(k) ? 'default' : 'primary'}
          onClick={() => onToggleKind(k)}
          sx={{ height: 20, fontSize: 10, textTransform: 'capitalize' }}
        />
      ))}
    </Stack>
  ), [kinds, hiddenKinds, onToggleKind]);

  const emptyMessage = kinds.length > 0 && kinds.every((kind) => hiddenKinds.has(kind))
    ? 'All component types are hidden.'
    : !hasData ? 'No values yet — start the simulation to collect statistics.' : null;
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      {kinds.length > 1 && filterBar}
      {emptyMessage && <Typography role="status" variant="caption" sx={{ color: 'text.secondary', px: 1, pb: 0.5 }}>{emptyMessage}</Typography>}
      <Box ref={containerRef} aria-hidden={!!emptyMessage} sx={{ flex: 1, minHeight: 0, visibility: emptyMessage ? 'hidden' : 'visible' }} />
    </Box>
  );
}
