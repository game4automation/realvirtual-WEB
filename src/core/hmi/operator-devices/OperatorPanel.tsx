// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * OperatorPanel (plan-542 F9) — a station's operator panel from a JSON config.
 *
 * Everything that is not the station lives here: the signal subscription
 * ({@link OperatorPanelPlugin}), the window (a {@link ControlWindow} on the
 * plate surface), the title bar (SIM/PLC chip - also the Simulation / PLC switch,
 * see PanelChip - the config's chips, the mini E-stop while collapsed), the status
 * strip with the restart
 * steps and the device grid. A station panel is pure data: normally a
 * `WebOperatorPanel` component in the model (plan-543), rendered by the
 * generic host `WebOperatorPanelHost`; code may still register a config
 * directly:
 *
 *   viewer.use(new OperatorPanelPlugin(config));
 *
 * The SIGNALS are the truth. Every device writes the input a PLC reads and
 * shows the output the PLC writes; the window keeps no state of its own — a
 * forced signal, an MCP write or a simulation reset shows up the same tick.
 * An invalid config, or one naming signals the model lacks, renders its
 * validation errors in the window instead of working controls.
 */

import { Fragment, useLayoutEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Box } from '@mui/material';
import {
  CheckCircleOutline, ErrorOutline, HourglassEmpty, InfoOutlined, PlayCircleOutline,
  WarningAmberOutlined,
} from '@mui/icons-material';
import type { UISlotEntry, UISlotProps } from '../../rv-ui-plugin';
import { RVBehavior } from '../../rv-behavior';
import { ControlWindow } from '../ControlWindow';
import {
  ACCENT, ERROR, FS, ICON_SIZE, INK_HIGH, INK_LOW, INK_MID, SUCCESS, WARN,
} from '../shared-sx';
import { useAiClicks } from '../ai-click-choreography-store';
import { CommandPushButton } from './CommandPushButton';
import { PanelLinkButton } from './PanelLinkButton';
import { EmergencyStop } from './EmergencyStop';
import { IlluminatedPushButton } from './IlluminatedPushButton';
import { SelectorSwitch } from './SelectorSwitch';
import { SetpointSlider } from './SetpointSlider';
import { DigitalReadout } from './DigitalReadout';
import { PanelNote } from './PanelNote';
import { KeyLegend } from './KeyLegend';
import { Chip, ConnectionModeChip, ConnectionModeReadout } from './PanelChip';
import {
  evaluateCondition, OFFLINE_SNAPSHOT, OperatorPanelController, resolveStatus,
  type OperatorPanelConfig, type OperatorPanelSnapshot, type OperatorPanelSource, type PanelLampConfig,
  type PanelStatusRule, type SignalReader, type StatusIcon, type StatusTone,
} from './operator-panel-model';

/**
 * Operator window zoom range. The smallest text of a panel is 10 px
 * (`FS.micro`, the compact status line), the common label 11 px (`FS.label`):
 * at 0.6 the smallest text becomes 6 px, accepted as an overview size.
 * The upper limit of 4 (a 300 px panel becomes 1200 px) is further limited
 * by viewport WIDTH only (see `zoomCap`); tall content scrolls below the title.
 */
export const OPERATOR_ZOOM_MIN = 0.6;
export const OPERATOR_ZOOM_MAX = 4;

// ─── Plugin (one window per config) ────────────────────────────────────

export type { OperatorPanelSnapshot } from './operator-panel-model';

/**
 * One window per config, as a viewer plugin: an {@link OperatorPanelController}
 * started on model load and stopped on clear, and an overlay slot whose
 * component reads the plugin by id. (A config carried by the model itself is
 * the `WebOperatorPanel` component's job — no plugin needed.)
 */
export class OperatorPanelPlugin extends RVBehavior implements OperatorPanelSource {
  readonly id: string;
  readonly slots: UISlotEntry[];
  readonly controller: OperatorPanelController;

  constructor(rawConfig: unknown) {
    super();
    this.controller = new OperatorPanelController(rawConfig);
    this.id = this.controller.id;
    const id = this.id;
    const Slot = (props: UISlotProps) => <OperatorPanel {...props} panelId={id} />;
    // A visibilityId and deliberately NO rule: the window is how the station
    // is operated, so it stays in every mode, the plain viewer included.
    this.slots = [{ slot: 'overlay', component: Slot, order: 100, visibilityId: id }];
  }

  /** The validated config, or null when its structure is invalid. */
  get config(): OperatorPanelConfig | null { return this.controller.config; }

  /** Every signal the panel reads or writes. */
  get signalNames(): readonly string[] { return this.controller.signalNames; }

  subscribe = (listener: () => void): (() => void) => this.controller.subscribe(listener);

  getSnapshot = (): OperatorPanelSnapshot => this.controller.getSnapshot();

  /** Writes an operator input. Ignored while the panel is not ready. */
  write(signal: string, value: boolean): void { this.controller.write(signal, value); }
  setLocalHold(signal: string, owner: object, down: boolean): void {
    this.controller.setLocalHold(signal, owner, down);
  }

  /** Writes an analog operator input (a slider) — plan-659. */
  writeNumber(signal: string, value: number): void { this.controller.writeNumber(signal, value); }

  protected onStart(): void {
    if (this.viewer) this.controller.start(this.viewer);
  }

  protected onDestroy(): void {
    this.controller.stop();
  }
}

// ─── Status strip ──────────────────────────────────────────────────────

const TONE: Record<StatusTone, { color: string; tint: boolean; icon: StatusIcon }> = {
  ok: { color: SUCCESS, tint: false, icon: 'check' },
  neutral: { color: INK_MID, tint: false, icon: 'hourglass' },
  action: { color: WARN, tint: true, icon: 'play' },
  fault: { color: ERROR, tint: true, icon: 'error' },
};

const ICONS: Record<StatusIcon, typeof ErrorOutline> = {
  check: CheckCircleOutline,
  hourglass: HourglassEmpty,
  play: PlayCircleOutline,
  error: ErrorOutline,
  warning: WarningAmberOutlined,
  info: InfoOutlined,
};

/**
 * One line: what the station is doing, and — while a restart is due — where in
 * the restart sequence the operator is (the steps as numbers, the current one
 * bright; the words in its tooltip and accessible name).
 */
function StatusStrip({ rule, restart, compact }: { rule: PanelStatusRule; restart?: OperatorPanelConfig['restart']; compact?: boolean }) {
  const tone = TONE[rule.tone];
  const Icon = ICONS[rule.icon ?? tone.icon];
  const steps = rule.step && restart ? restart.steps : null;
  return (
    <Box
      role="status"
      aria-label="Station state"
      data-state={rule.kind}
      sx={{
        display: 'flex', alignItems: 'center', gap: compact ? 0.5 : 0.75, px: compact ? 0.75 : 1,
        minHeight: compact ? 20 : 26, boxSizing: 'border-box',
        borderRadius: '4px',
        bgcolor: tone.tint ? `${tone.color}24` : 'transparent',
        border: `1px solid ${tone.tint ? `${tone.color}66` : 'rgba(255,255,255,0.08)'}`,
      }}
    >
      <Icon sx={{ fontSize: compact ? ICON_SIZE.sm : ICON_SIZE.md, color: tone.color }} />
      <Box component="span" data-part="state-text" sx={{ fontSize: compact ? FS.micro : FS.label, lineHeight: 1.3, fontWeight: 700, letterSpacing: '0.03em', color: INK_HIGH }}>
        {rule.text}
      </Box>
      {steps && restart && (
        <Box
          role="note"
          aria-label={`Restart after a stop: step ${rule.step} of ${steps.length}, ${steps[rule.step! - 1] ?? ''}`}
          title={restart.hint}
          sx={{ ml: 'auto', display: 'flex', gap: 0.5 }}
        >
          {steps.map((step, i) => {
            const current = i + 1 === rule.step;
            return (
              <Box
                key={step}
                component="span"
                title={step}
                data-current={current ? 'true' : undefined}
                sx={{
                  width: 16, height: 16, borderRadius: '50%', display: 'grid', placeItems: 'center',
                  fontSize: FS.label, fontWeight: 700, lineHeight: 1,
                  color: current ? INK_HIGH : INK_LOW,
                  border: `1px solid ${current ? INK_HIGH : 'rgba(255,255,255,0.25)'}`,
                }}
              >
                {i + 1}
              </Box>
            );
          })}
        </Box>
      )}
    </Box>
  );
}

// ─── Window ────────────────────────────────────────────────────────────

const NOOP_SUBSCRIBE = () => () => {};
const OFFLINE_GETTER = () => OFFLINE_SNAPSHOT;

interface DeviceCell {
  row: number;
  col: number;
  span: number;
  separated: boolean;
  items: ReactNode[];
}

export interface OperatorPanelProps extends UISlotProps {
  /** Window id (remembered position / collapsed state); also the plugin id looked up without `source`. */
  panelId: string;
  /** The panel runtime. Omitted → the {@link OperatorPanelPlugin} registered under `panelId`. */
  source?: OperatorPanelSource | null;
  /** Window title; defaults to the config's `title`. */
  title?: string;
  /** Where the window first appears; defaults to the config's `position`. */
  defaultPosition?: { x: number; y: number };
  /** Start collapsed (until the user expands it once — then the stored state wins). */
  defaultCollapsed?: boolean;
  /**
   * The node address of its `WebOperatorPanel` when this window is an instance of
   * the registered `operator-panel` window (plan-2578 P4, W5): the collapse
   * button is then its toggle through `ui.panel.toggle`.
   */
  windowTarget?: string;
  floating?: boolean;
}

/** The operator window of an operator panel: a {@link OperatorPanelSource} or the plugin with id `panelId`. */
/** Inset in px between a face-aligned row and its dividers. */
const FACE_ROW_INSET = 12;
const FACE_ROW_INSET_COMPACT = 8;

export function OperatorPanel({ viewer, panelId, source, title: titleProp, defaultPosition, defaultCollapsed, windowTarget, floating }: OperatorPanelProps) {
  const registeredWindow = windowTarget === undefined ? undefined : { panelId: 'operator-panel', target: windowTarget, viewer };
  const plugin = source ?? viewer?.getPlugin<OperatorPanelPlugin>(panelId);
  const snap = useSyncExternalStore(plugin?.subscribe ?? NOOP_SUBSCRIBE, plugin?.getSnapshot ?? OFFLINE_GETTER);
  // plan-2337: a remote press (`operatorPanel.press`) is shown on its device
  // while "Show AI clicks" is on; the press itself works either way.
  const showAiClicks = useAiClicks();
  const config = plugin?.config ?? null;
  const title = titleProp || config?.title || 'Operator panel';
  // Boundary n is below row n / above row n + 1. Only captions need a track;
  // a bare hairline overlays the existing boundary without moving any device.
  // Presentation metadata changes with the config, never with signal readings.
  const rowLayout = useMemo(() => {
    const formats = new Map((config?.rows ?? []).map((row) => [row.row, row]));
    const boundaries = new Map<number, { divider: boolean; title?: string }>();
    for (const row of formats.values()) {
      const divider = row.divider === 'above' || row.divider === 'below';
      if (!divider && !row.title) continue;
      const boundary = row.row - (row.divider === 'below' ? 0 : 1);
      const entry = boundaries.get(boundary) ?? { divider: false };
      entry.divider ||= divider;
      if (row.title) entry.title = row.title;
      boundaries.set(boundary, entry);
    }
    const ordered = [...boundaries].sort(([a], [b]) => a - b);
    const captions = ordered.filter(([, entry]) => entry.title).map(([boundary]) => boundary);
    const track = (row: number) => {
      let offset = 0;
      for (const boundary of captions) {
        if (boundary >= row) break;
        offset++;
      }
      return row + offset;
    };
    const rowColumns = new Map<number, Set<number>>();
    let lastRow = 0;
    for (const cell of [
      ...(config?.buttons ?? []), ...(config?.selectors ?? []), ...(config?.estops ?? []),
      ...(config?.sliders ?? []), ...(config?.readouts ?? []), ...(config?.links ?? []),
    ]) {
      lastRow = Math.max(lastRow, cell.row);
      const align = formats.get(cell.row)?.align;
      if (align !== 'center' && align !== 'spread') continue;
      const columns = rowColumns.get(cell.row) ?? new Set<number>();
      columns.add(cell.col);
      rowColumns.set(cell.row, columns);
    }
    // Sort merged cell keys numerically, once per config (R1-3). A cell's
    // maximum span and its current devices still come from place() below.
    const flexRows = new Map([...rowColumns].map(([row, columns]) => [
      row, [...columns].sort((a, b) => a - b).map((col) => `${row}:${col}`),
    ]));
    return { formats, boundaries: ordered, track, flexRows, lastRow };
  }, [config]);

  // valign center: the device FACES of a row (button ring, mushroom, knob ring, slider
  // track, readout window) share one centre line, and the row keeps the same inset to
  // its dividers on both sides. Faces are measured after layout, because captions and
  // legends above or below a face differ per device; written straight to the cells'
  // padding, so a re-measure never re-renders.
  // A state ref: the grid unmounts while the window is collapsed and must be re-measured.
  const [grid, setGrid] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (!grid) return;
    const inset = config?.density === 'compact' ? FACE_ROW_INSET_COMPACT : FACE_ROW_INSET;
    const align = () => {
      const scale = grid.offsetWidth > 0 ? grid.getBoundingClientRect().width / grid.offsetWidth : 1;
      const rows = new Map<string, { cell: HTMLElement; offset: number }[]>();
      for (const cell of grid.querySelectorAll<HTMLElement>('[data-face-row]')) {
        cell.style.paddingTop = `${inset}px`;
        const face = cell.querySelector<HTMLElement>('[data-face]');
        if (!face) continue;
        const f = face.getBoundingClientRect();
        // Rects are in screen px, the padding below in the cell's own px: a zoomed
        // window (and the shell's UI scale) makes them differ by `scale`.
        const offset = (f.top + f.height / 2 - cell.getBoundingClientRect().top) / scale;
        const row = cell.getAttribute('data-face-row')!;
        rows.set(row, [...(rows.get(row) ?? []), { cell, offset }]);
      }
      for (const cells of rows.values()) {
        const line = Math.max(...cells.map((c) => c.offset));
        for (const { cell, offset } of cells) cell.style.paddingTop = `${inset + line - offset}px`;
      }
    };
    align();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(align);
    observer?.observe(grid);
    return () => observer?.disconnect();
  }, [grid, config]);

  if (!config) {
    if (floating) return <Errors errors={snap.errors} />;
    return (
      <ControlWindow
        title={title}
        panelId={panelId}
        surface="plate"
        defaultWidth={300}
        defaultPosition={defaultPosition}
        defaultCollapsed={defaultCollapsed}
        registeredWindow={registeredWindow}
      >
        <Errors errors={snap.errors.length > 0 ? snap.errors : ['No operator panel plugin is registered under this id.']} />
      </ControlWindow>
    );
  }

  const off = !snap.ready;
  const v: SignalReader = (name) => snap.values[name] === true;
  const lamp = (l: PanelLampConfig | undefined) => l && ({
    color: l.color,
    on: v(l.signal),
    flash: !off && !!l.flashWhen && evaluateCondition(l.flashWhen, v),
    driven: l.simDriven !== false || !snap.simulated,
  });
  const rule = off ? null : resolveStatus(config, v);
  // plan-659: a plate that sits next to the machine it operates is packed
  // tighter. Opt-in — without `density` every panel keeps its old metrics.
  const compact = config.density === 'compact';

  const estop = (e: OperatorPanelConfig['estops'][number], size: 'full' | 'mini') => (
    <EmergencyStop
      key={`${e.label}-${size}`}
      label={e.label}
      size={size}
      value={v(e.signal)}
      normallyClosed={e.normallyClosed !== false}
      disabled={off}
      lamp={lamp(e.lamp)}
      onWrite={(value) => plugin?.write(e.signal, value)}
    />
  );

  const headerExtras = (
    <>
      {/* Readout and switch in one: a click toggles Simulation / PLC like the top bar's toggle. */}
      {viewer && snap.modeLabel ? <ConnectionModeChip viewer={viewer} /> : <ConnectionModeReadout modeLabel={snap.modeLabel} />}
      {!off && (config.chips ?? []).filter((c) => evaluateCondition(c.when, v)).map((c) => (
        <Chip key={c.label} label={c.label} color={c.tone === 'neutral' ? undefined : WARN}>{c.text}</Chip>
      ))}
    </>
  );

  // The device grid: every device on its cell; devices sharing a cell stack.
  const cells = new Map<string, DeviceCell>();
  // `span` (plan-659): an analog device needs more than a third of a 3-column
  // plate to be readable or draggable. Default 1 — every boolean device, and
  // every panel built before this, places exactly as before.
  const place = (row: number, col: number, node: ReactNode, separated = false, span?: number) => {
    const key = `${row}:${col}`;
    const cell = cells.get(key) ?? { row, col, span: 1, separated: false, items: [] };
    cell.items.push(node);
    cell.separated ||= separated;
    if (typeof span === 'number' && span > cell.span) cell.span = span;
    cells.set(key, cell);
  };
  const hold = (signal: string | undefined, button: object, down: boolean) => {
    if (!signal) return;
    if (plugin?.setLocalHold) plugin.setLocalHold(signal, button, down);
    else plugin?.write(signal, down);
  };
  config.buttons.forEach((b) => place(b.row, b.col, b.command !== undefined ? (
    <CommandPushButton
      key={`command:${b.command}:${b.row}:${b.col}`}
      command={b.command}
      viewer={viewer}
      label={b.label}
      legend={b.legend}
      cap={b.capColor}
      lamp={lamp(b.lamp)}
    />
  ) : (
    <RemotePressMark key={`signal:${b.signal}:${b.row}:${b.col}`} held={showAiClicks && !!b.signal && snap.held?.[b.signal] === true}>
      <IlluminatedPushButton
        label={b.label}
        legend={b.legend}
        cap={b.capColor}
        lamp={lamp(b.lamp)}
        disabled={off}
        onPress={() => hold(b.signal, b, true)}
        onRelease={() => hold(b.signal, b, false)}
      />
    </RemotePressMark>
  ), b.separated));
  config.selectors.forEach((s) => place(s.row, s.col, (
    <SelectorSwitch
      key={s.signal}
      label={s.label}
      caption={s.caption}
      variant={s.variant}
      disabled={off}
      positions={[
        { id: String(s.positions[0].value), legend: s.positions[0].legend },
        { id: String(s.positions[1].value), legend: s.positions[1].legend },
      ]}
      value={off ? null : String(v(s.signal))}
      lamp={lamp(s.lamp)}
      onChange={(id) => plugin?.write(s.signal, id === 'true')}
    />
  )));
  config.estops.forEach((e) => place(e.row, e.col, estop(e, 'full')));
  // plan-659, the analog devices. `n` reads the numeric snapshot — a signal the
  // model lacks never gets here (the config would not validate), so a missing
  // entry means "not read yet" and NaN is the honest reading for it.
  const n = (name: string): number => {
    const v = snap.numbers[name];
    return typeof v === 'number' ? v : NaN;
  };
  (config.sliders ?? []).forEach((s) => place(s.row, s.col, (
    <SetpointSlider
      key={s.signal}
      label={s.label}
      caption={s.caption}
      value={n(s.signal)}
      min={s.min}
      max={s.max}
      step={s.step}
      unit={s.unit}
      decimals={s.decimals}
      disabled={off}
      compact={compact}
      onChange={(v) => plugin?.writeNumber?.(s.signal, v)}
    />
  ), false, s.span));
  (config.readouts ?? []).forEach((r) => place(r.row, r.col, (
    <DigitalReadout
      key={r.signal ?? (r.signals ?? []).join(',')}
      label={r.label}
      values={r.signals ? r.signals.map(n) : [n(r.signal!)]}
      componentLabels={r.componentLabels}
      unit={r.unit}
      decimals={r.decimals}
      scale={r.scale}
      smoothingMs={r.smoothingMs}
      disabled={off}
      compact={compact}
    />
  ), false, r.span));
  // Links: application buttons that open a window of the viewer. They need no
  // signal, so they stay usable while the panel's signals are missing.
  (config.links ?? []).forEach((l) => place(l.row, l.col, (
    <PanelLinkButton key={`link:${l.panel}:${l.target ?? ''}:${l.row}:${l.col}`} label={l.label} panel={l.panel} target={l.target} viewer={viewer} />
  ), false, l.span));

  if (floating) return <>
    {snap.errors.length > 0 && <Errors errors={snap.errors} />}
    {[...cells.values()].sort((a, b) => a.row - b.row || a.col - b.col)
      .map(cell => <Fragment key={`${cell.row}:${cell.col}`}>{cell.items}</Fragment>)}
  </>;

  // Rows holding a stacked cell (two devices sharing one) — aligned on their centre.
  const stackedRows = new Set([...cells.values()].filter((c) => c.items.length > 1).map((c) => c.row));
  const columns = config.columns ?? 3;
  const columnGap = compact ? 6 : 8;
  // A row's valign wins; otherwise stacked rows centre and all others share a legend baseline.
  const verticalAlign = (row: number) => rowLayout.formats.get(row)?.valign ?? (stackedRows.has(row) ? 'center' : 'bottom');
  const faceAligned = (row: number) => rowLayout.formats.get(row)?.valign === 'center';
  const renderCell = (c: DeviceCell, flex = false) => (
    <Box
      key={`${c.row}:${c.col}`}
      data-cell={`${c.row}:${c.col}`}
      data-align={verticalAlign(c.row)}
      data-face-row={faceAligned(c.row) ? c.row : undefined}
      sx={{
        gridRow: rowLayout.track(c.row),
        gridColumn: c.span > 1 ? `${c.col} / span ${c.span}` : c.col,
        // The same width as a grid span: s columns plus s - 1 column gaps.
        flex: flex ? `0 0 calc(${100 * c.span / columns}% - ${columnGap * (columns - c.span) / columns}px)` : undefined,
        position: 'relative',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        // Vertical alignment is independent of horizontal row formatting (R1-2).
        // An explicit valign center aligns the faces (padding set after layout, see above).
        justifyContent: faceAligned(c.row) ? 'flex-start' : verticalAlign(c.row) === 'center' ? 'center' : 'flex-end',
        pb: faceAligned(c.row) ? `${compact ? FACE_ROW_INSET_COMPACT : FACE_ROW_INSET}px` : undefined,
        gap: compact ? 0.25 : 0.5,
        minWidth: 0,
        // A separated cell keeps its hairline inside the column gap.
        '&::before': c.separated
          ? { content: '""', position: 'absolute', left: -4.5, top: 4, bottom: 4, borderLeft: '1px solid rgba(255,255,255,0.12)' }
          : undefined,
      }}
    >
      {c.items.map((item, i) => (
        // Each device sharing a cell keeps its own caption, marks and face.
        <Fragment key={i}>
          {i > 0 && (
            <Box
              aria-hidden
              data-part="unit-divider"
              sx={{ width: '56%', flex: '0 0 1px', height: '1px', my: 0.5, bgcolor: 'rgba(255,255,255,0.18)' }}
            />
          )}
          {item}
        </Fragment>
      ))}
    </Box>
  );

  return (
    <ControlWindow
      title={title}
      panelId={panelId}
      surface="plate"
      defaultWidth={config.width ?? 300}
      defaultPosition={defaultPosition ?? config.position ?? { x: 80, y: 100 }}
      defaultCollapsed={defaultCollapsed}
      registeredWindow={registeredWindow}
      resizable={config.resizable === true}
      defaultHeight={config.height}
      // The viewer may zoom every operator window (a per-viewer convenience, not
      // a document field); a `resizable` one keeps its own free handles.
      zoomable={{ base: config.width ?? 300, min: OPERATOR_ZOOM_MIN, max: OPERATOR_ZOOM_MAX, heightCap: 'scroll' }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: compact ? 0.5 : 0.75 }}>{headerExtras}</Box>
      {snap.errors.length > 0 ? <Errors errors={snap.errors} /> : rule && <StatusStrip rule={rule} restart={config.restart} compact={compact} />}
      <Box
        ref={setGrid}
        data-part="device-grid"
        // Row gap 2 px: a legend box is two lines high, so rows are already apart.
        sx={{
          display: 'grid',
          position: 'relative',
          gridTemplateColumns: `repeat(${config.columns ?? 3}, minmax(0, 1fr))`,
          columnGap: compact ? 0.75 : 1,
          rowGap: compact ? 0 : 0.25,
          mt: compact ? 0.5 : 0,
        }}
      >
        {[...cells.values()].filter((c) => !rowLayout.flexRows.has(c.row)).map((c) => renderCell(c))}
        {[...rowLayout.flexRows].map(([row, rowCells]) => (
          <Box
            key={`row:${row}`}
            data-row={row}
            data-row-align={rowLayout.formats.get(row)!.align}
            sx={{
              gridRow: rowLayout.track(row),
              gridColumn: '1 / -1',
              display: 'flex',
              justifyContent: rowLayout.formats.get(row)!.align === 'center' ? 'center' : 'space-between',
              columnGap: compact ? 0.75 : 1,
              minWidth: 0,
            }}
          >
            {rowCells.map((key) => renderCell(cells.get(key)!, true))}
          </Box>
        ))}
        {rowLayout.boundaries.map(([boundary, entry]) => entry.title ? (
          <Box
            key={`boundary:${boundary}`}
            data-row-boundary={boundary}
            data-row-divider={entry.divider ? boundary : undefined}
            sx={{
              gridColumn: '1 / -1', gridRow: rowLayout.track(boundary + 1) - 1,
              display: 'flex', alignItems: 'center', gap: 0.75, mx: -1, py: 0.5,
              '&::before': entry.divider ? { content: '""', width: 16, flex: '0 0 auto', borderTop: '1px solid rgba(255,255,255,0.12)' } : undefined,
              '&::after': entry.divider ? { content: '""', flex: '1 0 16px', borderTop: '1px solid rgba(255,255,255,0.12)' } : undefined,
            }}
          >
            <Box
              component="span"
              data-row-title={boundary}
              sx={{
                minWidth: 0, mx: entry.divider ? 0 : 1,
                fontSize: FS.label, lineHeight: 1.3, fontWeight: 500, color: INK_MID,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}
            >
              {entry.title}
            </Box>
          </Box>
        ) : (
          <Box
            key={`boundary:${boundary}`}
            aria-hidden
            data-row-boundary={boundary}
            data-row-divider={boundary}
            sx={{
              position: 'absolute', gridColumn: '1 / -1',
              gridRow: `${rowLayout.track(boundary || 1)} / ${rowLayout.track(boundary || 1) + 1}`,
              left: -8, right: -8,
              // Outer lines sit in the plate padding; inner lines bisect the
              // existing row gap, including compact rows with a zero gap.
              top: boundary === 0 ? -4 : undefined,
              bottom: boundary === 0 ? undefined : boundary === rowLayout.lastRow ? -4 : compact ? -0.5 : -1.5,
              height: '1px', bgcolor: 'rgba(255,255,255,0.12)', pointerEvents: 'none',
            }}
          />
        ))}
      </Box>
      {config.notes?.map((note, index) => <PanelNote key={index} note={note} compact={compact} />)}
      {/* The legend card, last: the devices are what is operated, the keys are
          how — and it is read once, not watched (plan-659). */}
      {config.keyLegend && (
        <KeyLegend
          title={config.keyLegend.title}
          rows={config.keyLegend.keys}
          note={config.keyLegend.note}
          compact={compact}
        />
      )}
    </ControlWindow>
  );
}

/**
 * The visible half of a remote press (plan-2337): while the agent holds a
 * button, the device is drawn pressed in — a dimmed cap and an accent ring —
 * exactly where a pointer press would be seen. Pure presentation of the
 * controller's `held` state; the press itself never depends on it.
 */
function RemotePressMark({ held, children }: { held: boolean; children: ReactNode }) {
  return (
    <Box
      data-remote-press={held ? 'held' : undefined}
      sx={{
        width: '100%', display: 'flex', justifyContent: 'center', borderRadius: '6px',
        transition: 'box-shadow 120ms, filter 120ms',
        boxShadow: held ? `0 0 0 2px ${ACCENT}` : 'none',
        filter: held ? 'brightness(0.8)' : 'none',
      }}
    >
      {children}
    </Box>
  );
}

/** Validation errors in the window: the panel says what is wrong with its config. */
function Errors({ errors }: { errors: readonly string[] }) {
  return (
    <Box role="alert" aria-label="Operator panel configuration" sx={{ display: 'flex', gap: 0.75, fontSize: FS.label, color: INK_MID }}>
      <ErrorOutline sx={{ fontSize: ICON_SIZE.md, color: WARN, flex: '0 0 auto' }} />
      <Box component="ul" sx={{ m: 0, pl: 1.5, display: 'flex', flexDirection: 'column', gap: 0.25 }}>
        {errors.slice(0, 6).map((e) => <li key={e}>{e}</li>)}
        {errors.length > 6 && <li>… and {errors.length - 6} more</li>}
      </Box>
    </Box>
  );
}
