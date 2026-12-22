// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Operator panel automatic layout — measured in the real browser.
 *
 * What a real control box gets right and what the plate must reproduce for ANY
 * config, not only the one it was tuned on:
 *  - every cell of a row is equally wide (an even grid, not content-sized);
 *  - every 22 mm device face (push button, selector) has the SAME footprint and
 *    the faces of a row sit on one centre line;
 *  - the legends under the devices of a row start on one baseline;
 *  - a lit lamp or a turned knob changes nothing that is laid out;
 *  - a selector's position marks sit symmetrically left / right above the knob,
 *    apart, and inside their cell;
 *  - a setpoint slider reads caption and value on one line above its track.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { ConnectionModeController } from '../src/core/engine/rv-connection-mode';
import {
  OperatorPanel, OperatorPanelController, operatorPanelAnalogSignals, operatorPanelSignals,
  type OperatorPanelConfig,
} from '../src/core/hmi/operator-devices';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

vi.mock('../src/core/hmi/panel-anchor-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/panel-anchor-store')>(),
  getRecentAnchorPoint: () => null,
}));

/** The shape of the walker's plate: narrow, four columns, compact, mixed devices. */
const WALKER_LIKE: OperatorPanelConfig = {
  version: 1,
  id: 'layout-panel',
  title: 'Robot',
  width: 290,
  columns: 4,
  density: 'compact',
  selectors: [
    {
      label: 'Drive', caption: 'Drive', variant: 'knob', signal: 'Enable',
      positions: [{ legend: 'Off', value: false }, { legend: 'Run', value: true }],
      lamp: { signal: 'Running', color: 'green' }, row: 1, col: 1,
    },
    {
      label: 'Camera follow', caption: 'Follow', variant: 'knob', signal: 'Follow',
      positions: [{ legend: 'Off', value: false }, { legend: 'On', value: true }], row: 1, col: 2,
    },
  ],
  buttons: [
    { label: 'Reset', capColor: 'blue', signal: 'Reset', row: 1, col: 3 },
    { label: 'Push', capColor: 'yellow', signal: 'Push', lamp: { signal: 'Recovering', color: 'yellow' }, row: 1, col: 4 },
  ],
  estops: [],
  sliders: [
    { label: 'Walk speed', signal: 'CmdVx', min: -0.4, max: 0.6, step: 0.05, unit: 'm/s', decimals: 2, row: 2, col: 1, span: 4 },
  ],
  readouts: [
    { label: 'Dist', signal: 'Distance', unit: 'm', decimals: 2, row: 3, col: 1 },
    { label: 'Height', signal: 'Height', unit: 'mm', row: 3, col: 2 },
    { label: 'Falls', signal: 'Falls', row: 3, col: 3 },
    { label: 'Get-ups', signal: 'GetUps', row: 3, col: 4 },
  ],
  stackLight: [],
  status: [{ kind: 'idle', tone: 'neutral', text: 'READY' }],
};

function rig(config: OperatorPanelConfig = WALKER_LIKE) {
  const store = new SignalStore();
  for (const name of operatorPanelSignals(config)) store.register(name, `PLC/Robot/${name}`, false);
  for (const name of operatorPanelAnalogSignals(config)) store.register(name, `PLC/Robot/${name}`, 0, 'PLCInputFloat');
  let state: 'Connected' | 'Disconnected' = 'Disconnected';
  const mode = new ConnectionModeController({
    get connectionState() { return state; },
    setConnectionState: (s: 'Connected' | 'Disconnected') => { state = s; },
  });
  const panel = new OperatorPanelController(config);
  const viewer = { signalStore: store, connectionMode: mode, getPlugin: () => undefined };
  panel.start(viewer as never);
  render(
    <ThemeProvider theme={rvDarkTheme}>
      {/* eslint-disable-next-line @typescript-eslint/no-explicit-any */}
      <OperatorPanel viewer={viewer as any} panelId={config.id} source={panel} title="Robot" />
    </ThemeProvider>,
  );
  return { store };
}

const rect = (el: Element) => el.getBoundingClientRect();
const cellsOfRow = (row: number) => [...document.querySelectorAll(`[data-cell^="${row}:"]`)] as HTMLElement[];
/** The 22 mm device face of a cell: the ring around a cap or a knob. */
const faceOf = (cell: Element) => cell.querySelector('[data-part="ring"]') as HTMLElement;
const legendOf = (cell: Element) => [...cell.querySelectorAll('[data-part="legend"]')].pop() as HTMLElement;

/** Every laid-out box of row 1 that the eye compares, as numbers. */
function rowOneGeometry() {
  return cellsOfRow(1).map((c) => {
    const f = rect(faceOf(c));
    const l = rect(legendOf(c));
    return { cell: rect(c).width, fx: f.left, fy: f.top, fw: f.width, fh: f.height, ly: l.top, lh: l.height };
  });
}

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); });

describe('row formatting baseline (F5)', () => {
  // Same mixed-device fixture, with the two selectors sharing one cell. The
  // full-width slider still spans four columns; column 2 of row 1 stays empty.
  const stacked: OperatorPanelConfig = {
    ...WALKER_LIKE,
    selectors: WALKER_LIKE.selectors.map((selector) => ({ ...selector, col: 1 })),
  };

  type CellGeometry = readonly [left: number, top: number, width: number, height: number];
  type Baseline = {
    fixture: string;
    config: OperatorPanelConfig;
    density: NonNullable<OperatorPanelConfig['density']>;
    cells: Record<string, CellGeometry>;
  };

  // UNVERIFIED: these hard-coded values are derived from the unchanged renderer,
  // not recorded in Chromium. Browser execution is reserved for the wrapper,
  // which must verify ALL four tables before any renderer change. Coordinates
  // are relative to [data-surface="plate"], including its 8 px padding.
  // Without CssBaseline the 290 px window has 274 px of grid content. Column
  // gaps are 6 / 8 px; the grid starts at y=68 / 72. A selector is 90 px tall;
  // a pair adds the 1 px divider, 8 px margins and two 2 / 4 px cell gaps.
  const baselines: Baseline[] = [
    {
      fixture: 'mixed devices and spanning slider', config: WALKER_LIKE, density: 'compact',
      cells: {
        '1:1': [8, 68, 64, 90],
        '1:2': [78, 68, 64, 90],
        '1:3': [148, 68, 64, 90],
        '1:4': [218, 68, 64, 90],
        '2:1': [8, 158, 274, 26],
        '3:1': [8, 184, 64, 31],
        '3:2': [78, 184, 64, 31],
        '3:3': [148, 184, 64, 31],
        '3:4': [218, 184, 64, 31],
      },
    },
    {
      fixture: 'mixed devices and spanning slider', config: WALKER_LIKE, density: 'comfortable',
      cells: {
        '1:1': [8, 72, 62.5, 90],
        '1:2': [78.5, 72, 62.5, 90],
        '1:3': [149, 72, 62.5, 90],
        '1:4': [219.5, 72, 62.5, 90],
        '2:1': [8, 164, 274, 32],
        '3:1': [8, 198, 62.5, 44],
        '3:2': [78.5, 198, 62.5, 44],
        '3:3': [149, 198, 62.5, 44],
        '3:4': [219.5, 198, 62.5, 44],
      },
    },
    {
      fixture: 'stacked selectors and spanning slider', config: stacked, density: 'compact',
      cells: {
        '1:1': [8, 68, 64, 193],
        '1:3': [148, 68, 64, 193],
        '1:4': [218, 68, 64, 193],
        '2:1': [8, 261, 274, 26],
        '3:1': [8, 287, 64, 31],
        '3:2': [78, 287, 64, 31],
        '3:3': [148, 287, 64, 31],
        '3:4': [218, 287, 64, 31],
      },
    },
    {
      fixture: 'stacked selectors and spanning slider', config: stacked, density: 'comfortable',
      cells: {
        '1:1': [8, 72, 62.5, 197],
        '1:3': [149, 72, 62.5, 197],
        '1:4': [219.5, 72, 62.5, 197],
        '2:1': [8, 271, 274, 32],
        '3:1': [8, 305, 62.5, 44],
        '3:2': [78.5, 305, 62.5, 44],
        '3:3': [149, 305, 62.5, 44],
        '3:4': [219.5, 305, 62.5, 44],
      },
    },
  ];

  it.each(baselines)('$fixture without rows ($density)', ({ config, density, cells }) => {
    rig({ ...config, density });
    const plate = document.querySelector('[data-surface="plate"]')!;
    expect(plate).not.toBeNull();
    const origin = rect(plate);
    const actual = Object.fromEntries([...plate.querySelectorAll('[data-cell]')].map((cell) => {
      const bounds = rect(cell);
      return [cell.getAttribute('data-cell')!, [
        bounds.left - origin.left, bounds.top - origin.top, bounds.width, bounds.height,
      ]];
    }));
    // Catch missing, additional or incorrectly merged cells before comparing boxes.
    expect(Object.keys(actual).sort()).toEqual(Object.keys(cells).sort());
    for (const [id, expected] of Object.entries(cells)) {
      for (const [axis, index] of [['left', 0], ['top', 1], ['width', 2], ['height', 3]] as const) {
        expect(actual[id][index], `${id}.${axis}`).toBeGreaterThanOrEqual(expected[index] - 1);
        expect(actual[id][index], `${id}.${axis}`).toBeLessThanOrEqual(expected[index] + 1);
      }
    }
  });
});

describe('operator panel automatic layout', () => {
  it('cells of a row are equally wide', () => {
    rig();
    for (const row of [1, 3]) {
      const widths = cellsOfRow(row).map((c) => rect(c).width);
      expect(widths).toHaveLength(4);
      for (const w of widths) expect(Math.abs(w - widths[0])).toBeLessThan(0.5);
    }
  });

  it('every device face has the same footprint, on one centre line', () => {
    rig();
    const faces = cellsOfRow(1).map(faceOf);
    expect(faces).toHaveLength(4);
    const first = rect(faces[0]);
    for (const f of faces.map(rect)) {
      expect(f.width).toBeCloseTo(first.width, 1);
      expect(f.height).toBeCloseTo(first.height, 1);
      expect(f.top + f.height / 2).toBeCloseTo(first.top + first.height / 2, 0);
    }
    // ... centred in its own cell.
    for (const c of cellsOfRow(1)) {
      const cr = rect(c);
      const fr = rect(faceOf(c));
      expect(Math.abs((fr.left + fr.width / 2) - (cr.left + cr.width / 2))).toBeLessThan(1);
    }
  });

  it('the legends of a row share one baseline and one height', () => {
    rig();
    const legends = cellsOfRow(1).map(legendOf).map(rect);
    for (const l of legends) {
      expect(l.top).toBeCloseTo(legends[0].top, 0);
      expect(l.height).toBeCloseTo(legends[0].height, 0);
    }
    const readouts = cellsOfRow(3).map(legendOf).map(rect);
    for (const l of readouts) expect(l.top).toBeCloseTo(readouts[0].top, 0);
  });

  it('a lit lamp or a turned knob moves nothing', () => {
    const { store } = rig();
    const before = rowOneGeometry();
    act(() => {
      store.set('Enable', true);
      store.set('Running', true);
      store.set('Recovering', true);
      store.set('Follow', true);
    });
    expect(document.querySelector('[data-part="ring"][data-glow="true"]')).not.toBeNull();
    const after = rowOneGeometry();
    expect(after).toEqual(before);
  });

  it('selector marks sit symmetrically left / right above the knob, apart and inside the cell', () => {
    rig();
    for (const name of ['Drive', 'Camera follow']) {
      const group = screen.getByRole('radiogroup', { name: new RegExp(`^${name}`) });
      const cell = group.closest('[data-cell]') as HTMLElement;
      const knob = rect(group.querySelector('[data-part="ring"]')!);
      const [left, right] = [...group.querySelectorAll('[role="radio"] [data-part="mark-text"]')].map(rect);
      const cx = knob.left + knob.width / 2;
      // Symmetric: both marks' centres equally far from the knob's axis (±1 px of text width rounding).
      const dl = cx - (left.left + left.width / 2);
      const dr = (right.left + right.width / 2) - cx;
      expect(dl).toBeGreaterThan(0);
      expect(Math.abs(dl - dr)).toBeLessThan(3);
      // Apart: never crowded into one word.
      expect(right.left - left.right).toBeGreaterThanOrEqual(10);
      // On one line, above the knob's centre (the pointer's end positions).
      expect(Math.abs(left.top - right.top)).toBeLessThan(0.5);
      expect(left.bottom).toBeLessThan(knob.top + knob.height / 2);
      // Inside the cell: a mark never reaches into the neighbour.
      const cr = rect(cell);
      expect(left.left).toBeGreaterThanOrEqual(cr.left - 0.5);
      expect(right.right).toBeLessThanOrEqual(cr.right + 0.5);
    }
  });

  it('a slider reads caption and value on one line above its track', () => {
    rig();
    const slider = document.querySelector('[data-device="setpoint-slider"]') as HTMLElement;
    const caption = rect(slider.querySelector('[data-part="caption"]')!);
    const value = rect(slider.querySelector('[data-part="value"]')!);
    const rail = rect(slider.querySelector('.MuiSlider-rail')!);
    expect(Math.abs((caption.top + caption.height / 2) - (value.top + value.height / 2))).toBeLessThan(2);
    expect(caption.right).toBeLessThanOrEqual(value.left);
    expect(value.bottom).toBeLessThanOrEqual(rail.top);
    // The caption starts where the track starts; the value ends where it ends.
    expect(Math.abs(caption.left - rail.left)).toBeLessThan(2);
    expect(Math.abs(value.right - rail.right)).toBeLessThan(2);
  });
});

describe('operator panel row formatting', () => {
  const densities = ['compact', 'comfortable'] as const;
  const aligns = ['start', 'center', 'spread'] as const;
  const grid = () => document.querySelector('[data-part="device-grid"]')!;
  const plate = () => document.querySelector('[data-surface="plate"]')!;
  const cell = (id: string) => document.querySelector(`[data-cell="${id}"]`)!;
  const cx = (bounds: DOMRect) => bounds.left + bounds.width / 2;
  const cy = (bounds: DOMRect) => bounds.top + bounds.height / 2;
  const near = (actual: number, expected: number) => expect(Math.abs(actual - expected)).toBeLessThan(0.6);
  const columnWidth = (density: typeof densities[number], columns = 4) => (
    (rect(grid()).width - (columns - 1) * (density === 'compact' ? 6 : 8)) / columns
  );
  const sparse = (stacked: boolean): OperatorPanelConfig => ({
    ...WALKER_LIKE,
    buttons: [{ ...WALKER_LIKE.buttons[0], col: 4 }],
    selectors: (stacked ? WALKER_LIKE.selectors : WALKER_LIKE.selectors.slice(0, 1))
      .map((selector) => ({ ...selector, col: 2 })),
  });
  const geometry = () => [...document.querySelectorAll('[data-cell]')].map((element) => ({
    id: element.getAttribute('data-cell'),
    boxes: [element, ...element.querySelectorAll('[data-part="ring"], [data-part="legend"], [data-device]')]
      .map((box) => { const r = rect(box); return [r.left, r.top, r.width, r.height]; }),
  }));

  for (const density of densities) {
    for (const stacked of [false, true]) {
      it.each(aligns)(`%s is horizontal on a ${stacked ? 'stacked' : 'normal'} row (${density})`, (align) => {
        const config = { ...sparse(stacked), density };
        rig(config);
        const before = cellsOfRow(1).map((element) => ({
          id: element.getAttribute('data-cell')!,
          top: rect(element).top, height: rect(element).height,
          faceTop: rect(faceOf(element)).top, legendTop: rect(legendOf(element)).top,
        }));
        cleanup();
        rig({ ...config, rows: [{ row: 1, align }] });
        const bounds = rect(grid());
        const first = rect(cell('1:2'));
        const last = rect(cell('1:4'));
        const width = columnWidth(density);
        const gap = density === 'compact' ? 6 : 8;
        near(first.width, width);
        near(last.width, width);
        if (align === 'start') {
          // Explicit start retains authored columns even for stacked rows.
          near(first.left, bounds.left + width + gap);
          near(last.right, bounds.right);
          expect(cell('1:2').parentElement).toBe(grid());
        } else if (align === 'center') {
          near((first.left + last.right) / 2, cx(bounds));
          near(last.left - first.right, gap);
          expect(cell('1:2').parentElement?.getAttribute('data-row-align')).toBe('center');
        } else {
          near(first.left, bounds.left);
          near(last.right, bounds.right);
        }
        for (const previous of before) {
          const current = cell(previous.id);
          expect(current.getAttribute('data-align')).toBe(stacked ? 'center' : 'bottom');
          near(rect(current).top, previous.top);
          near(rect(current).height, previous.height);
          near(rect(faceOf(current)).top, previous.faceTop);
          near(rect(legendOf(current)).top, previous.legendTop);
          expect(getComputedStyle(current).justifyContent).toBe(stacked ? 'center' : 'flex-end');
        }
        // A lone button remains vertically centred beside a stack, bottom-aligned otherwise.
        const button = cell('1:4').firstElementChild!;
        if (stacked) near(cy(rect(button)), cy(first));
        else near(rect(button).bottom, first.bottom);
      });

      it(`a divider-only entry preserves every device box (${density}, stacked=${stacked})`, () => {
        const config = { ...sparse(stacked), density };
        rig(config);
        const before = geometry();
        cleanup();
        rig({ ...config, rows: [{ row: 1, divider: 'below' }] });
        expect(geometry()).toEqual(before);
        expect(document.querySelectorAll('[data-row-divider]')).toHaveLength(1);
        expect(cell('1:2').parentElement).toBe(grid());
      });
    }

    it(`valign center puts every face of the row on one centre line, bottom keeps the baseline (${density})`, () => {
      rig({ ...sparse(true), density, rows: [{ row: 1, valign: 'center' }] });
      const faces = cellsOfRow(1).map((current) => {
        expect(current.getAttribute('data-align')).toBe('center');
        expect(current.getAttribute('data-face-row')).toBe('1');
        return cy(rect(current.querySelector('[data-face]')!));
      });
      for (const face of faces) near(face, faces[0]);
      // The highest face keeps the full inset to the row's top edge.
      const inset = density === 'compact' ? 8 : 12;
      const tops = cellsOfRow(1).map((current) => parseFloat(current.style.paddingTop));
      near(Math.min(...tops), inset);
      cleanup();
      rig({ ...sparse(true), density, rows: [{ row: 1, valign: 'bottom' }] });
      for (const current of cellsOfRow(1)) {
        expect(current.hasAttribute('data-face-row')).toBe(false);
        expect(getComputedStyle(current).justifyContent).toBe('flex-end');
      }
    });

    it(`centres a spanning cell with its full grid width (${density})`, () => {
      rig({
        ...WALKER_LIKE, density,
        sliders: [{ ...WALKER_LIKE.sliders![0], col: 2, span: 2 }],
        rows: [{ row: 2, align: 'center' }],
      });
      const span = rect(cell('2:2'));
      near(span.width, 2 * columnWidth(density) + (density === 'compact' ? 6 : 8));
      near(cx(span), cx(rect(plate())));
      // Rows without an entry keep direct grid cells, including the original columns.
      expect(cell('1:1').parentElement).toBe(grid());
      expect(cell('3:4').parentElement).toBe(grid());
    });

    it(`keeps empty rows settings on the unchanged grid path (${density})`, () => {
      rig({ ...WALKER_LIKE, density });
      const before = geometry();
      cleanup();
      rig({ ...WALKER_LIKE, density, rows: [] });
      expect(geometry()).toEqual(before);
      expect(document.querySelector('[data-row]')).toBeNull();
      expect(document.querySelector('[data-row-boundary]')).toBeNull();
    });

    it.each(['center', 'spread'] as const)(`%s sorts merged mixed-device cells numerically and counts spans (${density})`, (align) => {
      rig({
        ...WALKER_LIKE, density, columns: 12, width: 740,
        buttons: [
          { ...WALKER_LIKE.buttons[0], col: 10 },
          { ...WALKER_LIKE.buttons[1], col: 4 },
        ],
        selectors: [{ ...WALKER_LIKE.selectors[0], col: 2 }],
        estops: [{ label: 'Emergency stop', signal: 'Stop', row: 1, col: 8 }],
        sliders: [{ ...WALKER_LIKE.sliders![0], row: 1, col: 6, span: 2 }],
        readouts: [{ ...WALKER_LIKE.readouts![0], row: 1, col: 4, span: 2 }],
        rows: [{ row: 1, align }],
      });
      const row = cellsOfRow(1);
      expect(row.map((element) => element.getAttribute('data-cell'))).toEqual(['1:2', '1:4', '1:6', '1:8', '1:10']);
      expect(cell('1:4').querySelectorAll('[data-part="unit-divider"]')).toHaveLength(1);
      expect(cell('1:4').querySelector('[data-device="digital-readout"]')).not.toBeNull();
      const boxes = row.map(rect);
      const width = columnWidth(density, 12);
      const gap = density === 'compact' ? 6 : 8;
      for (const [index, span] of [1, 2, 2, 1, 1].entries()) near(boxes[index].width, span * width + (span - 1) * gap);
      const gaps = boxes.slice(1).map((box, index) => box.left - boxes[index].right);
      for (const distance of gaps) near(distance, gaps[0]);
      if (align === 'center') {
        near(gaps[0], gap);
        near((boxes[0].left + boxes[4].right) / 2, cx(rect(plate())));
      } else {
        near(boxes[0].left, rect(grid()).left);
        near(boxes[4].right, rect(grid()).right);
        expect(gaps[0]).toBeGreaterThan(gap);
      }
    });

    it.each([false, true])(`merges untitled adjacent boundaries without moving devices (${density}, reversed=%s)`, (reversed) => {
      rig({ ...WALKER_LIKE, density });
      const before = geometry();
      cleanup();
      const rows = [{ row: 1, divider: 'below' as const }, { row: 2, divider: 'above' as const }];
      rig({ ...WALKER_LIKE, density, rows: reversed ? rows.reverse() : rows });
      expect(document.querySelectorAll('[data-row-divider]')).toHaveLength(1);
      expect(document.querySelector('[data-row-divider="1"]')).not.toBeNull();
      expect(geometry()).toEqual(before);
    });

    it.each([
      { row: 2, divider: 'above' as const },
      { row: 1, divider: 'below' as const },
    ])(`places a full-plate $divider line on the correct boundary (${density})`, (format) => {
      rig({ ...WALKER_LIKE, density, rows: [format] });
      const line = rect(document.querySelector('[data-row-divider="1"]')!);
      const surface = rect(plate());
      near(line.left, surface.left);
      near(line.right, surface.right);
      near(line.height, 1);
      const above = Math.max(...cellsOfRow(1).map((element) => rect(element).bottom));
      const below = Math.min(...cellsOfRow(2).map((element) => rect(element).top));
      near(cy(line), (above + below) / 2);
      // A compact row gap is zero: allow half the 1 px boundary stroke on each
      // adjoining box, with no line crossing a device's interior.
      expect(line.top).toBeGreaterThanOrEqual(above - 0.5);
      expect(line.bottom).toBeLessThanOrEqual(below + 0.5);
      for (const element of document.querySelectorAll('[data-cell] > *')) {
        if (element.hasAttribute('data-part')) continue;
        const device = rect(element);
        expect(line.bottom <= device.top + 0.5 || line.top >= device.bottom - 0.5).toBe(true);
      }
    });

    it.each([
      [{ row: 1, divider: 'below' as const }, { row: 2, divider: 'above' as const, title: 'Readings' }],
      [{ row: 2, divider: 'above' as const }, { row: 1, divider: 'below' as const, title: 'Readings' }],
    ])(`merges adjacent divider declarations and their caption (${density})`, (...rows) => {
      rig({ ...WALKER_LIKE, density, rows });
      expect(document.querySelectorAll('[data-row-divider]')).toHaveLength(1);
      const boundary = document.querySelector('[data-row-divider="1"]')!;
      const title = document.querySelector('[data-row-title="1"]')!;
      expect(title.textContent).toBe('Readings');
      expect(title.parentElement).toBe(boundary);
      near(rect(boundary).left, rect(plate()).left);
      near(rect(boundary).right, rect(plate()).right);
      near(cy(rect(title)), cy(rect(boundary)));
      expect(rect(title).left).toBeGreaterThan(rect(boundary).left);
      expect(rect(title).right).toBeLessThan(rect(boundary).right);
      expect(rect(boundary).top).toBeGreaterThanOrEqual(rect(cell('1:1')).bottom);
      expect(rect(boundary).bottom).toBeLessThanOrEqual(rect(cell('2:1')).top);
      expect(getComputedStyle(boundary, '::before').borderTopWidth).toBe('1px');
      expect(getComputedStyle(boundary, '::after').borderTopWidth).toBe('1px');
    });

    it(`places captions above by default and in the line below when requested (${density})`, () => {
      rig({
        ...WALKER_LIKE, density,
        rows: [{ row: 2, title: 'Speed' }, { row: 3, divider: 'below', title: 'Readings' }],
      });
      const above = document.querySelector('[data-row-title="1"]')!;
      const below = document.querySelector('[data-row-title="3"]')!;
      expect(above.textContent).toBe('Speed');
      expect(above.parentElement?.hasAttribute('data-row-divider')).toBe(false);
      expect(rect(above).top).toBeGreaterThanOrEqual(rect(cell('1:1')).bottom);
      expect(rect(above).bottom).toBeLessThanOrEqual(rect(cell('2:1')).top);
      expect(below.textContent).toBe('Readings');
      expect(below.parentElement?.getAttribute('data-row-divider')).toBe('3');
      expect(rect(below).top).toBeGreaterThanOrEqual(rect(cell('3:1')).bottom);
      expect(rect(below).bottom).toBeLessThanOrEqual(rect(plate()).bottom);
    });

    it(`keeps outer dividers inside the plate and clear of devices (${density})`, () => {
      rig({ ...WALKER_LIKE, density, rows: [{ row: 1, divider: 'above' }, { row: 3, divider: 'below' }] });
      const above = rect(document.querySelector('[data-row-divider="0"]')!);
      const below = rect(document.querySelector('[data-row-divider="3"]')!);
      expect(above.top).toBeGreaterThanOrEqual(rect(plate()).top);
      expect(above.bottom).toBeLessThanOrEqual(rect(cell('1:1')).top);
      expect(below.top).toBeGreaterThanOrEqual(rect(cell('3:1')).bottom);
      expect(below.bottom).toBeLessThanOrEqual(rect(plate()).bottom);
    });
  }
});
