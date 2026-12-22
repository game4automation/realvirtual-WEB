// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, readdirSync, readFileSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { stageFilteredSourceTree } from '../scripts/_workspace-lib.mjs';
import { assertNoPublishableSource } from '../scripts/_rv-publishable-source.mjs';

it.skipIf(process.env.RV_RUN_WORKSPACE_BUILD !== '1')(
  'builds embed-pro in an isolated commercial workspace (requires RV_RUN_WORKSPACE_BUILD=1 and npm access)',
  () => {
    const destination = mkdtempSync(join(tmpdir(), 'rv-embed-pro-workspace-'));
    try {
      const staged = stageFilteredSourceTree({
        coreRoot: resolve(import.meta.dirname, '..'),
        privateRoot: resolve(import.meta.dirname, '../../realvirtual-WebViewer-Private~'),
        destinationRoot: destination,
        profile: { tier: 'commercial', restrictedFeatures: [] },
        delivery: { project: 'Embed build test', tier: 'commercial', restrictedFeatures: [],
          remote: 'git@example.invalid:embed-test.git', mirror: null, connectChannel: 'stable',
          connectLicenseKey: 'RVC1-PLACEHOLDER', projectKey: null },
      });
      const check = (dir: string) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          expect(lstatSync(path).isSymbolicLink(), path).toBe(false);
          if (entry.isDirectory()) check(path);
          else if (/\.(?:ts|mjs|json)$/.test(path)) {
            expect(readFileSync(path, 'utf8'), path).not.toMatch(/[A-Za-z]:[\\/]realvirtual6[\\/]|[\\/]Assets[\\/]realvirtual-WebViewer/);
          }
        }
      };
      check(destination);
      const env = { ...process.env };
      delete env.NODE_PATH; delete env.RV_PRIVATE_ROOT; delete env.RV_CORE_ROOT;
      const npm = (args: string[]) => execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args,
        { cwd: staged.coreRoot, env, stdio: 'pipe', timeout: 600000, shell: process.platform === 'win32' });
      npm(['ci', '--no-audit', '--no-fund']);
      npm(['run', 'build:embed-pro']);
      const dist = join(staged.coreRoot, 'dist-embed-pro');
      expect(existsSync(join(dist, 'rv-embed-pro.js'))).toBe(true);
      assertNoPublishableSource(dist);
    } finally { rmSync(destination, { recursive: true, force: true }); }
  }, 1200000,
);
