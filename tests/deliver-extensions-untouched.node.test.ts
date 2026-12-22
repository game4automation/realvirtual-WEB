// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { applySnapshot } from '../scripts/_workspace-lib.mjs';

it.each([false, true])('preserves extension bytes on first/update delivery (update=%s)', update => {
  const root = mkdtempSync(join(tmpdir(), 'rv-ext-snapshot-'));
  const clone = join(root, 'clone'), stage = join(root, 'stage');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: clone, encoding: 'utf8' });
  try {
    mkdirSync(join(clone, 'extensions'), { recursive: true });
    mkdirSync(join(stage, 'extensions'), { recursive: true });
    git('init');
    writeFileSync(join(clone, 'extensions', 'index.ts'), 'customer bytes');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture');
    if (update) git('tag', 'delivery/1.0.0');
    writeFileSync(join(stage, 'extensions', 'index.ts'), 'must never arrive');
    writeFileSync(join(stage, 'delivery-manifest.json'), JSON.stringify({ manifestVersion: 3, projects: {} }));
    // Even uncommitted customer extension changes must never be read or reported.
    writeFileSync(join(clone, 'extensions', 'index.ts'), Buffer.from([0, 255, 13, 10]));
    const logs: string[] = [];
    applySnapshot(stage, clone, { version: '2.0.0', log: (s: string) => logs.push(s) });
    expect(readFileSync(join(clone, 'extensions', 'index.ts'))).toEqual(Buffer.from([0, 255, 13, 10]));
    expect(logs.join('')).not.toContain('extensions');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
