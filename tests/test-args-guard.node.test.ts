// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkVitestFileArgs, VALUE_OPTIONS } from '../scripts/test-args-guard.mjs';

const ROOT = path.resolve(__dirname, '..');
const cwd = path.join(ROOT, 'guard-fixture');
const file = 'tests/example.node.test.ts';
const folder = 'tests';
const absolute = path.resolve(cwd, 'absolute.test.ts');
const existing = new Set([path.resolve(cwd, file), path.resolve(cwd, folder), absolute]);
const exists = (candidate: string) => existing.has(candidate);
const check = (args: string[], env: Record<string, string> = {}) =>
  checkVitestFileArgs(args, { env, cwd, exists });

describe('checkVitestFileArgs', () => {
  it('refuses an unattended implicit full suite', () => {
    expect(check([], { RV_TEST_UNATTENDED: '1' })).toMatchObject({
      ok: false, message: expect.stringContaining('RV_TEST_FULL'),
    });
  });

  it('allows deliberate full suites and interactive empty lists', () => {
    expect(check([], { RV_TEST_UNATTENDED: '1', RV_TEST_FULL: '1' })).toEqual({ ok: true, files: [] });
    expect(check([])).toEqual({ ok: true, files: [] });
  });

  it('names every invalid argument and explains the escape hatches', () => {
    const result = check(['tes', 'another-fragment']);
    if (result.ok) throw new Error('fragments were accepted');
    expect(result.message).toContain('tes');
    expect(result.message).toContain('another-fragment');
    expect(result.message).toContain('substring filter');
    expect(result.message).toContain('RV_TEST_ALLOW_FILTER');
  });

  it('accepts existing files, folders and absolute paths in order', () => {
    expect(check([file, folder, absolute])).toEqual({ ok: true, files: [file, folder, absolute] });
  });

  it.each(['run', 'watch', 'dev', 'bench', 'related', 'list'])('skips the leading %s subcommand', (command) => {
    expect(check([command, file])).toEqual({ ok: true, files: [file] });
    expect(check([folder, command]).ok).toBe(false);
  });

  it('skips known option values, including equals syntax', () => {
    expect(check(['--config', 'vitest.node.config.ts', 'run', '--maxWorkers', '8',
      '--maxWorkers=8', '-t', 'some name', '--exclude', 'tests/x.ts', file]))
      .toEqual({ ok: true, files: [file] });
    for (const option of VALUE_OPTIONS) {
      expect(check(['run', option, 'non-path value', file])).toEqual({ ok: true, files: [file] });
    }
  });

  it('treats unknown options and logHeapUsage as boolean', () => {
    expect(check(['--weird', 'value'])).toMatchObject({
      ok: false, message: expect.stringContaining('--opt=value'),
    });
    expect(check(['--weird=value', '--logHeapUsage', file])).toEqual({ ok: true, files: [file] });
    expect(check(['--logHeapUsage', 'value']).ok).toBe(false);
  });

  it('treats everything after -- as files, including subcommands and options', () => {
    expect(check(['run', '--', file])).toEqual({ ok: true, files: [file] });
    expect(check(['--', 'run', '--config'])).toMatchObject({
      ok: false, message: expect.stringContaining('"--config"'),
    });
    expect(check(['--', 'run']).ok).toBe(false);
  });

  it.each(['1', ' TRUE ', 'On', ' yes '])('recognizes truthy value %s', (value) => {
    expect(check(['tes'], { RV_TEST_ALLOW_FILTER: value })).toEqual({ ok: true, files: ['tes'] });
    expect(check([], { RV_TEST_UNATTENDED: value }).ok).toBe(false);
    expect(check([], { RV_TEST_UNATTENDED: '1', RV_TEST_FULL: value }).ok).toBe(true);
  });

  it('does not let filter permission authorize an empty unattended run', () => {
    expect(check([], { RV_TEST_UNATTENDED: '1', RV_TEST_ALLOW_FILTER: '1' }).ok).toBe(false);
    expect(check(['tes'], { RV_TEST_ALLOW_FILTER: 'false' }).ok).toBe(false);
  });
});

describe('wrapper argument rejection before runner startup', () => {
  it.each([
    { args: ['tes-no-such-fragment'], message: 'RV_TEST_ALLOW_FILTER' },
    { args: [], message: 'RV_TEST_FULL' },
  ])('exits 2 for $args with the lock disabled', ({ args, message }) => {
    const child = spawnSync(process.execPath, ['scripts/with-test-lock.mjs', 'vitest', 'run', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, RV_TEST_UNATTENDED: '1', RV_TEST_LOCK: 'off',
        RV_TEST_FULL: '', RV_TEST_ALLOW_FILTER: '' },
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(2);
    const output = child.stdout + child.stderr;
    expect(output).toContain(message);
    expect(output).not.toContain('running without the machine-wide test lock');
    expect(output).not.toContain('RUN  v');
  });
});
