// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { main } from '../scripts/publish-project.mjs';
import { publishAudience } from '../scripts/lib/rv-publish-audience.mjs';

const code = 'a'.repeat(32);
const zone = 'rv-partner-fixture';
const registration = { target: 'partner-zone', storageZone: zone };
const flags = ['--unpublish', '--dry-run'];
const invalid = ['', '..', 'a/b', 'examples', 'A'.repeat(32), 'a'.repeat(31), 'a'.repeat(33), 'a%2fb', 'a%5Cb', ' ' + code];
let root: string, dir: string;
const list = vi.fn<(prefix: string) => Promise<unknown>>();
const runBuild = vi.fn();
const write = (value: string | undefined) => writeFileSync(join(dir, 'project.json'), JSON.stringify({ name: 'Line', code: value }));
const run = (args: string[], storageZone = zone, registrations = [registration]) =>
  main(args, { root, runBuild, env: { PROJECTS_DIR: join(root, 'projects'), BUNNY_STORAGE_ZONE: storageZone,
    BUNNY_PRIVATE_PROJECT_CODE: code, BUNNY_STORAGE_KEY: 'test' }, preview: { registrations, list } });

describe.runIf(publishAudience() === 'dev')('read-only project preview', () => {
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'rv-preview-'));
    dir = join(root, 'projects/Line');
    mkdirSync(dir, { recursive: true });
    write(code);
    list.mockReset().mockResolvedValue([]);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('unexpected network'); }));
  });
  afterEach(() => {
    try {
      expect(runBuild).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(readdirSync(root)).toEqual(['projects']);
      expect(readdirSync(dir)).toEqual(['project.json']);
    } finally {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['--code', '--project'])('lists only the exact prefix via %s and masks the report', async selector => {
    const before = readFileSync(join(dir, 'project.json'));
    list.mockResolvedValueOnce([{ ObjectName: 'p', IsDirectory: true, Path: '/' + zone + '/' + code + '/' },
      { ObjectName: 'index.html', IsDirectory: false, Length: 42, Version: 'version1' }])
      .mockResolvedValueOnce([{ ObjectName: 'project.json', IsDirectory: false }]);
    await run([...flags, selector, selector === '--code' ? code : 'Line']);
    expect(list.mock.calls).toEqual([[code + '/'], [code + '/p/']]);
    const report = vi.mocked(console.log).mock.calls.flat().join('\n');
    expect(report).not.toContain(code);
    for (const word of [zone, '<code>/', 'Directories', 'Files', 'index.html', '42 B', 'version1', 'p/project.json', 'unknown', '0 deletions', 'Contact realvirtual']) {
      expect(report).toContain(word);
    }
    expect(readFileSync(join(dir, 'project.json'))).toEqual(before);
  });

  it.each([...invalid, undefined])('rejects invalid manifest or direct codes (%s)', async value => {
    write(value);
    await expect(run([...flags, '--project', 'Line'])).rejects.toThrow();
    await expect(run([...flags, '--code', value ?? ''])).rejects.toThrow();
    expect(list).not.toHaveBeenCalled();
  });

  it.each(['realvitual-web', 'rv-partner-fixture.web.realvirtual.io', 'wrong-prefix', 'rv-partner-other', ''])('rejects zone %s', async z => {
    await expect(run([...flags, '--code', code], z)).rejects.toThrow(/zone/);
    expect(list).not.toHaveBeenCalled();
  });

  it('refuses missing, duplicate and wrong-target registrations before listing', async () => {
    for (const entries of [[], [registration, registration], [{ ...registration, target: 'other' }]]) {
      await expect(run([...flags, '--project', 'Line'], zone, entries)).rejects.toThrow(/registration/);
    }
    expect(list).not.toHaveBeenCalled();
  });

  it('never falls through to publishing on mixed, duplicate or incomplete arguments', async () => {
    for (const options of [[], ['--confirm', 'digest'], ['--force'], ['--init'], ['--list'], ['--no-build'],
      ['--code', code], ['--project', 'Line'], ['--unpublish'], ['--dry-run'], ['--help'], ['extra']]) {
      await expect(run(['--unpublish', '--project', 'Line', ...(options.length ? ['--dry-run', ...options] : [])])).rejects.toThrow();
    }
    expect(list).not.toHaveBeenCalled();
  });

  it.each(['', '..', 'a/b', 'a%2fb', 'a%5Cb', 'a\\b', 'a%252fb', 'x?y', '#x', '.', 'a\n', 'b'.repeat(32) + '/p'])
  ('rejects ambiguous child %j before recursing', async name => {
    list.mockResolvedValueOnce([{ ObjectName: 'p', IsDirectory: true }, { ObjectName: name, IsDirectory: true }]);
    await expect(run([...flags, '--code', code])).rejects.toThrow();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it('checks nested response paths against the selected zone and code', async () => {
    const child = { ObjectName: 'child', IsDirectory: true };
    for (const rows of [null, {}, [child, child], [{ ...child, IsDirectory: 1 }], [{ ...child, Version: 'x\ny' }],
      [{ ...child, StorageZoneName: 'rv-partner-other' }],
      ...[...invalid, 'b'.repeat(32)].map(first => [{ ...child, Path: '/' + zone + '/' + first + '/p/' }])]) {
      list.mockReset().mockResolvedValueOnce([{ ObjectName: 'p', IsDirectory: true }]).mockResolvedValueOnce(rows);
      await expect(run([...flags, '--project', 'Line'])).rejects.toThrow();
      expect(list.mock.calls).toEqual([[code + '/'], [code + '/p/']]);
    }
  });

  it('keeps storage errors and private paths out of output', async () => {
    list.mockRejectedValueOnce(new Error(code));
    await expect(run([...flags, '--code', code])).rejects.toThrow(/^Storage listing failed/);
    expect(console.log).not.toHaveBeenCalled();
  });
});

it('limits the preview module to the audience guard and the supplied directory reader', () => {
  const source = readFileSync('scripts/lib/rv-unpublish.mjs', 'utf8');
  expect(source.match(/^import .*$/gm)).toEqual(["import { requirePublishGate } from './rv-publish-audience.mjs';"]);
  expect(source).not.toMatch(/DELETE|\.putFile|\.purge|fetch\(|import\(|[Ll]ock|[Ww]riteFile|[Bb]uild/);
});
