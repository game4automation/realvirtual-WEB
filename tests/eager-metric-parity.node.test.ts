// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2656 9.4c: the ratchet helper and every measuring CLI agree on one fixture tree. */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { codeBytes, eagerGraph } from './helpers/static-import-graph';
import { EAGER_METRIC_FIXTURE, FULL_FIXTURE_PATHS, PIN_FIXTURE_PATHS } from './helpers/eager-metric-fixture';
// @ts-expect-error -- plain Node .mjs implementation has no declarations.
import { PIN_METRIC } from '../scripts/lib/eager-metric.mjs';
// @ts-expect-error — plain Node .mjs implementation, no declarations in this phase's scope.
import { buildReport, parseLog } from '../scripts/lib/eager-core-report.mjs';

const ROOT = resolve(__dirname, '..');
const directories: string[] = [];
afterAll(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', ...args], { cwd: root, encoding: 'utf8', windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixture() {
  const parent = mkdtempSync(join(tmpdir(), 'rv-eager-parity-'));
  directories.push(parent);
  const root = resolve(parent, 'realvirtual-WebViewer~');
  const privateRoot = resolve(parent, 'realvirtual-WebViewer-Private~');
  for (const directory of [root, privateRoot]) {
    mkdirSync(directory);
    git(directory, 'init', '-b', 'main');
    git(directory, 'config', 'core.autocrlf', 'false');
  }
  for (const [file, text] of Object.entries(EAGER_METRIC_FIXTURE)) {
    const path = resolve(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, 'utf8');
  }
  const pinnedPaths = PIN_METRIC === 'pin' ? PIN_FIXTURE_PATHS : FULL_FIXTURE_PATHS;
  const pinBytes = pinnedPaths.reduce((sum, file) => sum + codeBytes(resolve(root, file)), 0);
  mkdirSync(resolve(root, 'tests'));
  writeFileSync(resolve(root, 'tests/bundle-budgets.json'), JSON.stringify({ pins: {
    'eager-source-graph': { measuredBytes: pinBytes, budgetBytes: pinBytes + 100, reserveBytes: 100 },
  } }));
  mkdirSync(resolve(privateRoot, 'src'));
  writeFileSync(resolve(privateRoot, 'src/unreachable.ts'), 'export const privateFixture = 1;\n');
  for (const directory of [root, privateRoot]) {
    git(directory, 'add', '.');
    git(directory, 'commit', '-m', 'Metric parity fixture');
    git(directory, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  }
  return { root, refs: `web=${git(root, 'rev-parse', 'HEAD')},private=${git(privateRoot, 'rev-parse', 'HEAD')}` };
}

function cli(script: string, root: string, args: string[]) {
  const result = spawnSync(process.execPath, [resolve(ROOT, 'scripts', script), ...args], {
    cwd: ROOT, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, RV_EAGER_ROOT: root, RV_EXTENSIONS_DIR: '', RV_EAGER_ENFORCE: '0' },
  });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr + result.stdout).toBe(0);
  return result.stdout;
}

describe('eager metric parity (plan-2656 9.4c)', { timeout: 60_000 }, () => {
  it.each(['pin', 'full'] as const)('all tools measure the same %s bytes', metric => {
    const { root, refs } = fixture();
    const graph = eagerGraph(resolve(root, 'src/main.ts'), { metric });
    const ratchetBytes = [...graph].reduce((sum, file) => sum + codeBytes(file), 0);
    const expectedPaths = metric === 'pin' ? PIN_FIXTURE_PATHS : FULL_FIXTURE_PATHS;
    expect([...graph].map(file => file.slice(root.length + 1).replace(/\\/g, '/')).sort()).toEqual(expectedPaths);
    const socket = JSON.parse(cli('measure-socket-eager.mjs', root, ['--metric', metric]).split(/\r?\n/)[0]);
    const sourceLog = cli('eager-core-report.mjs', root, ['--source', '--ndjson', '--metric', metric]);
    const parts = parseLog(sourceLog);
    const report = buildReport(parts);
    const deltaLog = cli('eager-delta.mjs', root, ['--root', root, '--base', refs, '--head', refs, '--metric', metric]);
    const line = deltaLog.split(/\r?\n/).find(row => row.startsWith('RV-EAGER-DELTA '))!;
    const delta = JSON.parse(line.slice('RV-EAGER-DELTA '.length));
    expect(socket.metric).toBe(metric);
    expect(parts.meta[0]).toMatchObject({ metric, pinMetric: PIN_METRIC });
    expect(report.totals.source.metric).toBe(metric);
    expect(delta.metric).toBe(metric);
    expect([socket.bytes, report.totals.source.bytes, delta.base.bytes, delta.head.bytes])
      .toEqual([ratchetBytes, ratchetBytes, ratchetBytes, ratchetBytes]);
    expect(delta.totalDelta).toBe(0);
    expect(report.checks.every((row: { ok: boolean }) => row.ok)).toBe(true);
    if (metric === PIN_METRIC) {
      expect(socket.deltaFromPin).toBe(0);
      expect(report.totals.source.pin.deltaFromPin).toBe(0);
      const defaultSocket = JSON.parse(cli('measure-socket-eager.mjs', root, []).split(/\r?\n/)[0]);
      const defaultReport = buildReport(parseLog(cli('eager-core-report.mjs', root, ['--source', '--ndjson'])));
      expect(defaultSocket).toEqual(socket);
      expect(defaultReport.totals.source).toEqual(report.totals.source);
    } else {
      expect(socket.budget).toBeNull();
      expect(socket.deltaFromPin).toBeNull();
      expect(report.totals.source.pin).toBeNull();
    }
  });
});
