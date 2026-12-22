// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The ONE state chart (core/stats/StateStackChart): pure helpers.
 * The continuous stack takes its colours from the state vocabulary and its order from the
 * DES stack; the DES series are unchanged by the move of the chart into core.
 */
import { describe, it, expect } from 'vitest';
import { COMPONENT_STATES } from '../src/core/material-flow/rv-component-state';
import { STATE_STACK_ORDER, orderStateNames, stateStackEntries, stateStackColor } from '../src/core/stats/state-stack';
import { DES_STATE_STACK } from '../src/plugins/des/hmi/des-stat-colors';
import { buildStackSeries, type DESStatsRow } from '../src/plugins/des/hmi/DESStatsChart';

const vocab = (n: string) => COMPONENT_STATES.find((s) => s.name === n)!.color;
type Vals = Record<string, number>;

describe('continuous stack entries', () => {
  it('uses the vocabulary colours, in the DES stack order and with its labels', () => {
    const e = stateStackEntries<Vals>(['Empty', 'Working', 'Blocked'], (r, n) => r[n] ?? 0);
    expect(e.map((x) => x.label)).toEqual(['Working', 'Blocked', 'Empty']);
    for (const x of e) expect(x.color).toBe(vocab(x.label));
    const des = DES_STATE_STACK.filter((s) => ['Working', 'Blocked', 'Empty'].includes(s.label));
    expect(des.map((s) => [s.label, s.color])).toEqual(e.map((x) => [x.label, x.color]));
  });

  it('keeps the core stack order identical to DES_STATE_STACK', () => {
    expect([...STATE_STACK_ORDER]).toEqual(DES_STATE_STACK.map((s) => s.label));
  });

  it('puts Paused, Idle and an extra state after the stack, coloured from the vocabulary', () => {
    const names = orderStateNames(['Extra', 'Idle', 'Failure', 'Paused', 'Working']);
    expect(names).toEqual(['Working', 'Failure', 'Paused', 'Idle', 'Extra']);
    const e = stateStackEntries<Vals>(names, (r, n) => r[n] ?? 0);
    expect(e.find((x) => x.label === 'Idle')!.color).toBe(vocab('Idle'));
    expect(e.find((x) => x.label === 'Paused')!.color).toBe(vocab('Paused'));
    expect(e.find((x) => x.label === 'Extra')!.color).toBe(stateStackColor('Extra'));
    expect(stateStackColor('Extra')).toMatch(/^hsl\(/);
  });

  it('reads the value of a row per state', () => {
    const e = stateStackEntries<Vals>(['Working', 'Idle'], (r, n) => r[n] ?? 0);
    expect(e.map((x) => x.value({ Working: 67, Idle: 33 }))).toEqual([67, 33]);
  });
});

describe('DES series are unchanged', () => {
  const base: DESStatsRow = {
    path: 'p', name: 'n', kind: 'k', workingPercent: 0, chargingPercent: 0, transportPercent: 0,
    slowedPercent: 0, stoppedPercent: 0, setupPercent: 0, blockedPercent: 0, emptyPercent: 0,
    failurePercent: 0, outputPerHour: 0, totalProcessed: 0, currentState: '',
  };
  it('matches the series snapshotted before the refactor', () => {
    const rows: DESStatsRow[] = [
      { ...base, workingPercent: 61.234, blockedPercent: 12.55, emptyPercent: 26.216 },
      { ...base, path: 'q', name: 'm', chargingPercent: 10.04, transportPercent: 30.06, slowedPercent: 5.55,
        stoppedPercent: 4.44, setupPercent: 2.22, failurePercent: 1.11, workingPercent: 46.58 },
    ];
    const series = buildStackSeries(rows);
    expect(series.map((s) => [s.name, s.itemStyle.color, s.data])).toEqual([
      ['Working', '#00c853', [61.2, 46.6]], ['Charging', '#d500f9', [0, 10]],
      ['Transport', '#00b8d4', [0, 30.1]], ['Slowed', '#ff6d00', [0, 5.5]],
      ['Setup', '#2979ff', [0, 2.2]], ['Blocked', '#ffab00', [12.6, 0]],
      ['Stopped', '#ff1744', [0, 4.4]], ['Empty', '#90a4ae', [26.2, 0]],
      ['Failure', '#f44336', [0, 1.1]],
    ]);
    for (const s of series) {
      expect(s.type).toBe('bar'); expect(s.stack).toBe('util'); expect(s.barMaxWidth).toBe(28);
    }
  });
});
