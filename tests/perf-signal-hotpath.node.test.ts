// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import path from 'node:path';
// @ts-expect-error Node tooling intentionally remains dependency-free JavaScript.
import { parseOptions, percentile, summarise, buildReport } from '../scripts/perf-signal-hotpath.mjs';

const machine = {
  hostname: 'fixture', os: 'TestOS', cpuModel: 'Test CPU', cpuCount: 8,
  nodeVersion: 'v22.18.0', webViewerCommit: null,
};
const syntheticRuns = (scale: number) => [
  { nsPerOp: 30 * scale, heapDeltaBytes: 300 },
  { nsPerOp: 10 * scale, heapDeltaBytes: -100 },
  { nsPerOp: 20 * scale, heapDeltaBytes: 100 },
];

describe('signal hot-path benchmark helpers (no real measurements)', () => {
  it('parses defaults and explicit options without loading source modules', () => {
    expect(parseOptions([])).toEqual({ signals: 2000, ticks: 5000, repeats: 5, warmup: 500, out: null, smoke: false });
    expect(parseOptions(['--signals', '100', '--ticks', '200', '--repeats', '3', '--warmup', '0', '--out', 'report.json']))
      .toEqual({ signals: 100, ticks: 200, repeats: 3, warmup: 0, out: path.resolve('report.json'), smoke: false });
  });

  it('applies smoke sizes regardless of flag order and preserves the output file', () => {
    for (const argv of [
      ['--smoke', '--signals', '100', '--ticks', '200', '--repeats', '9', '--warmup', '20'],
      ['--signals', '100', '--ticks', '200', '--repeats', '9', '--warmup', '20', '--smoke'],
      ['--smoke'],
    ]) {
      expect(parseOptions([...argv, '--out', 'smoke.json'])).toEqual({
        signals: 50, ticks: 50, repeats: 2, warmup: 10, smoke: true, out: path.resolve('smoke.json'),
      });
    }
  });

  it('rejects unknown flags, missing values and invalid measurement sizes', () => {
    for (const argv of [
      ['--unknown'], ['--out'], ['--out', '--smoke'], ['--ticks'],
      ['--signals', '0'], ['--signals', '3'], ['--signals', 'NaN'],
      ['--ticks', '0'], ['--ticks', '1.5'], ['--ticks', 'Infinity'],
      ['--repeats', '-1'], ['--warmup', '-1'], ['--ticks', ' '],
      ['--signals', '9007199254740992'], ['--signals', '2000', '--ticks', '9007199254740991'],
    ]) expect(() => parseOptions(argv)).toThrow();
  });

  it('summarises fixed samples and uses nearest-rank p95 without mutating input', () => {
    const values = [9, 1, 5, 3, 7];
    expect(summarise(values)).toEqual({ median: 5, p95: 9, min: 1, max: 9 });
    expect(values).toEqual([9, 1, 5, 3, 7]);
    expect(summarise([8, 2])).toEqual({ median: 5, p95: 8, min: 2, max: 8 });
    expect(summarise([4])).toEqual({ median: 4, p95: 4, min: 4, max: 4 });
    expect(percentile(Array.from({ length: 20 }, (_, i) => 20 - i), 0.95)).toBe(19);
    expect(percentile(values, 0)).toBe(1);
    expect(percentile(values, 1)).toBe(9);
    for (const invalid of [[], [NaN], [Infinity]]) expect(() => summarise(invalid)).toThrow();
    for (const fraction of [-0.1, 1.1, NaN]) expect(() => percentile(values, fraction)).toThrow();
  });

  it('builds the versioned JSON report and ratios from synthetic runs', () => {
    const params = { ...parseOptions([]), repeats: 3 };
    const runs = {
      reference: syntheticRuns(1), store: syntheticRuns(2),
      'transport-worker': syntheticRuns(3), 'transport-inline': syntheticRuns(4),
    };
    const createdAt = '2026-11-12T12:00:00.000Z';
    const report = buildReport(machine, params, runs, { createdAt });
    expect(report).toMatchObject({ schema: 'rv-perf-signal-hotpath/1', createdAt, machine, params });
    expect(Object.keys(report.scenarios)).toEqual(['reference', 'store', 'transport-worker', 'transport-inline']);
    expect(report.scenarios.reference).toEqual({
      medianNsPerOp: 20, p95NsPerOp: 30, minNsPerOp: 10, maxNsPerOp: 30,
      medianHeapDeltaBytes: 100, runs: runs.reference,
    });
    expect(report.scenarios.store.medianNsPerOp).toBe(40);
    expect(report.relative).toEqual({ store: 2, 'transport-worker': 3, 'transport-inline': 4 });
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
    expect(runs.reference).toEqual(syntheticRuns(1));
  });

  it('rejects incomplete runs and nonfinite measurements instead of emitting invalid JSON', () => {
    const params = { ...parseOptions([]), repeats: 3 };
    const runs = {
      reference: syntheticRuns(1), store: syntheticRuns(2),
      'transport-worker': syntheticRuns(3), 'transport-inline': syntheticRuns(4),
    };
    expect(() => buildReport(machine, params, { ...runs, store: [] })).toThrow('store');
    expect(() => buildReport(machine, params, { ...runs, store: runs.store.slice(1) })).toThrow('store');
    for (const nsPerOp of [0, -1, NaN, Infinity]) {
      expect(() => buildReport(machine, params, {
        ...runs, reference: runs.reference.map(run => ({ ...run, nsPerOp })),
      })).toThrow('reference');
    }
    expect(() => buildReport(machine, params, {
      ...runs, store: runs.store.map(run => ({ ...run, heapDeltaBytes: NaN })),
    })).toThrow('store');
  });
});
