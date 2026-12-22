// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SensorHistoryPanel — Floating, draggable, resizable panel that shows
 * deterministic sensor history for either a single WebSensor or all
 * WebSensors as a logic-analyzer multi-grid.
 *
 * Opened by the "Show" button in a pinned WebSensor tooltip
 * (see WebSensorTooltipContent.tsx). Single-instance — a second "Show"
 * on a different sensor replaces the currently shown sensor.
 *
 * The shell is a {@link FloatingPanel} with the fixed id `sensor-history`
 * (plan-2578 W1/W11): drag, resize, geometry, the X "Close" and Escape (shared
 * window stack) come from there. The store's session layout seeds the first
 * placement.
 */

import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { Box, ToggleButton, ToggleButtonGroup } from '@mui/material';
import {
  Timeline as TimelineIcon,
  ViewAgenda,
} from '@mui/icons-material';
import { useEChart } from '../../hooks/use-echart';
import { useViewer } from '../../hooks/use-viewer';
import type { RVViewer } from '../rv-viewer';
import { RVWebSensor } from '../engine/rv-web-sensor';
import {
  sensorHistoryStore,
  useSensorHistory,
  type SensorHistoryRef,
  type SensorHistoryMode,
  type SensorHistoryWindow,
} from './sensor-history-store';
import {
  generateHistory,
  WINDOW_SEC,
} from './sensor-history-data';
import {
  buildSingleOption,
  buildAllOption,
  allModeCanvasHeight,
  DEFAULT_CHART_THEME,
} from './sensor-history-chart-options';
import { FloatingPanel } from './FloatingPanel';

const SENSOR_HISTORY_WINDOW = { panelId: 'sensor-history' } as const;

// ─── Constants ─────────────────────────────────────────────────────────

const MIN_W = 400;
const MIN_H = 200;
const WINDOW_OPTIONS: SensorHistoryWindow[] = ['1m', '5m', '15m', '1h'];

/** Hard cap — more than this many tracks in all-mode would hurt perf/readability. */
const ALL_MODE_MAX = 64;

// ─── Helpers ───────────────────────────────────────────────────────────

/** Collect all RVWebSensor instances from the scene, as SensorHistoryRefs. */
function collectAllWebSensors(viewer: RVViewer): SensorHistoryRef[] {
  const reg = viewer.registry;
  if (!reg) return [];
  const entries = reg.getAll<RVWebSensor>('WebSensor');
  const refs: SensorHistoryRef[] = [];
  for (const { path, instance } of entries) {
    if (!instance) continue;
    refs.push({
      path,
      label: instance.Label || path.split('/').pop() || '(sensor)',
      isInt: Boolean(instance.SignalInt),
    });
  }
  // Sort by label so the stacked layout is stable across renders.
  refs.sort((a, b) => a.label.localeCompare(b.label));
  if (refs.length > ALL_MODE_MAX) refs.length = ALL_MODE_MAX;
  return refs;
}

// ─── Title-bar toolbar (window + mode selectors) ───────────────────────

function PanelToolbar({
  mode,
  window: win,
  onModeChange,
  onWindowChange,
}: {
  mode: SensorHistoryMode;
  window: SensorHistoryWindow;
  onModeChange: (m: SensorHistoryMode) => void;
  onWindowChange: (w: SensorHistoryWindow) => void;
}) {
  return (
    <>
      <Box sx={{ ml: 'auto' }} />

      {/* Window selector */}
      <ToggleButtonGroup
        size="small"
        exclusive
        value={win}
        onChange={(_, v) => { if (v) onWindowChange(v as SensorHistoryWindow); }}
        sx={{ height: 24, '& .MuiToggleButton-root': { px: 1, py: 0.1, fontSize: 10 } }}
      >
        {WINDOW_OPTIONS.map(opt => (
          <ToggleButton key={opt} value={opt} aria-label={`Window ${opt}`}>{opt}</ToggleButton>
        ))}
      </ToggleButtonGroup>

      {/* Mode toggle */}
      <ToggleButtonGroup
        size="small"
        exclusive
        value={mode}
        onChange={(_, v) => { if (v) onModeChange(v as SensorHistoryMode); }}
        sx={{ height: 24, ml: 0.5, '& .MuiToggleButton-root': { px: 1, py: 0.1, fontSize: 10 } }}
      >
        <ToggleButton value="single" aria-label="Single sensor view">
          <TimelineIcon sx={{ fontSize: 14, mr: 0.5 }} />
          Single
        </ToggleButton>
        <ToggleButton value="all" aria-label="All sensors view">
          <ViewAgenda sx={{ fontSize: 14, mr: 0.5 }} />
          All
        </ToggleButton>
      </ToggleButtonGroup>
    </>
  );
}

// ─── Main Panel ────────────────────────────────────────────────────────

export function SensorHistoryPanel() {
  const state = useSensorHistory();
  const viewer = useViewer();
  const { activeSensor, mode, window: win, layout } = state;
  // The session layout seeds the first placement only; afterwards the
  // FloatingPanel keeps the geometry under its panelId.
  const [seed] = useState(() => ({ x: layout.x, y: layout.y, w: Math.max(MIN_W, layout.w), h: Math.max(MIN_H, layout.h) }));

  // Close automatically on model-cleared.
  useEffect(() => {
    const off = viewer.on('model-cleared', () => sensorHistoryStore.close());
    return () => { off(); };
  }, [viewer]);

  // All-mode: enumerate the full sensor list (memoed per viewer).
  // Depends on the scene being loaded — recomputed on model-loaded for freshness.
  const [sceneVersion, setSceneVersion] = useState(0);
  useEffect(() => {
    const offLoaded = viewer.on('model-loaded', () => setSceneVersion(v => v + 1));
    const offCleared = viewer.on('model-cleared', () => setSceneVersion(v => v + 1));
    // Sensors of placed references register AFTER model-loaded (scene-ready contract).
    const offReady = viewer.on('placements-materialized', () => setSceneVersion(v => v + 1));
    return () => { offLoaded(); offCleared(); offReady(); };
  }, [viewer]);

  const allSensors = useMemo<SensorHistoryRef[]>(() => {
    if (!activeSensor) return [];
    if (mode === 'all') return collectAllWebSensors(viewer);
    return [activeSensor];
  // sceneVersion intentionally included to trigger recollection on scene change
  }, [mode, viewer, activeSensor, sceneVersion]);

  // Generate history per sensor for the current window.
  // Date.now() is captured inside useMemo so results stay stable between re-renders
  // that don't change [allSensors, win].
  const nowMs = useMemo(() => Date.now(), [allSensors, win]);
  const allSeries = useMemo(
    () => allSensors.map(s => ({
      sensor: s,
      series: generateHistory(s.path, WINDOW_SEC[win], s.isInt, nowMs),
    })),
    [allSensors, win, nowMs],
  );

  // Build ECharts option.
  const option = useMemo(() => {
    if (!activeSensor) return null;
    if (allSeries.length === 0) return null;
    if (mode === 'single') {
      // Single mode always renders the activeSensor (first + only element).
      return buildSingleOption(allSeries[0].series, activeSensor, win, DEFAULT_CHART_THEME);
    }
    return buildAllOption(allSeries, activeSensor.path, win, DEFAULT_CHART_THEME);
  }, [mode, allSeries, activeSensor, win]);

  // Keep a ref to the latest option so the onInit callback can apply it
  // as soon as ECharts finishes its init (50ms delay). Without this, the
  // initial setOption fires before chartInstance is created → empty panel.
  const optionRef = useRef(option);
  optionRef.current = option;

  // Keep a stable ref to allSensors for the click handler.
  const allSensorsRef = useRef(allSensors);
  allSensorsRef.current = allSensors;

  const { containerRef, chartInstance } = useEChart({
    open: !!activeSensor,
    enableWindowResize: true,
    onInit: (chart) => {
      if (optionRef.current) chart.setOption(optionRef.current, true);

      // Click on a sensor track → focus camera on that sensor in 3D.
      chart.on('click', (params: { seriesIndex?: number }) => {
        const idx = params.seriesIndex ?? 0;
        const ref = allSensorsRef.current[idx];
        if (!ref) return;
        const reg = viewer.registry;
        if (!reg) return;
        const node = reg.getNode(ref.path);
        if (node) {
          viewer.fitToNodes([node]);
          viewer.emit('object-focus', { path: ref.path, node });
        }
        // Switch active sensor in store so single-mode follows the click.
        sensorHistoryStore.open(ref);
      });
    },
  });

  // Apply option with notMerge=true so mode-switches single↔all fully reset
  // the xAxis/yAxis/grid structure (otherwise old arrays linger).
  useEffect(() => {
    if (!chartInstance.current || !option) return;
    chartInstance.current.setOption(option, true);
  }, [option, chartInstance]);

  const onModeChange = useCallback((m: SensorHistoryMode) => sensorHistoryStore.setMode(m), []);
  const onWindowChange = useCallback((w: SensorHistoryWindow) => sensorHistoryStore.setWindow(w), []);
  const onClose = useCallback(() => sensorHistoryStore.close(), []);

  const isEmpty = allSeries.length === 0;

  return (
    <FloatingPanel
      open={!!activeSensor}
      onClose={onClose}
      // X/Escape = `ui.panel.close {panelId:'sensor-history'}` (plan-2578 P4, core-window-openers).
      registeredWindow={SENSOR_HISTORY_WINDOW}
      panelId="sensor-history"
      title={activeSensor?.label ?? 'Sensor history'}
      titleColor={DEFAULT_CHART_THEME.accent}
      role="dialog"
      aria-label={activeSensor?.label ?? 'Sensor history'}
      defaultWidth={seed.w}
      defaultHeight={seed.h}
      minWidth={MIN_W}
      minHeight={MIN_H}
      defaultPosition={{ x: seed.x, y: seed.y }}
      anchorToClick={false}
      toolbar={<PanelToolbar mode={mode} window={win} onModeChange={onModeChange} onWindowChange={onWindowChange} />}
    >
      {!activeSensor ? null : isEmpty ? (
        <Box sx={{
          flex: 1,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: 'rgba(255,255,255,0.5)',
          fontSize: 12,
        }}>
          No WebSensors in the current scene
        </Box>
      ) : mode === 'all' && allSensors.length > 6 ? (
        /* Scrollable wrapper for all-mode: ECharts canvas has a fixed height
           based on track count; outer Box scrolls when panel is smaller. */
        <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
          <Box
            ref={containerRef}
            sx={{ width: '100%', height: allModeCanvasHeight(allSensors.length) }}
          />
        </Box>
      ) : (
        <Box ref={containerRef} sx={{ flex: 1, minHeight: 0 }} />
      )}
    </FloatingPanel>
  );
}