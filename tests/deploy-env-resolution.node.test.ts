// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

//! Local temporary files only: no deploy, build, private repo or network.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDeployEnv } from '../scripts/lib/deploy-env.mjs';
import { loadDotEnv as publishEnv } from '../scripts/publish-project.mjs';
import { loadDotEnv as embedEnv } from '../scripts/embed-deploy.mjs';

describe('shared deploy credential loading', () => {
  let work: string;
  let root: string;
  let external: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv-deploy-env-'));
    root = join(work, 'viewer');
    mkdirSync(root);
    external = join(work, 'deploy.env');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  });

  const loaders = [
    ['helper', (root: string, env: Record<string, string>) => loadDeployEnv({ root, env })],
    ['publish-project', publishEnv],
    ['embed-deploy', embedEnv],
  ] as const;

  for (const [name, load] of loaders) {
    describe(name, () => {
      it('reads only the explicit file, preserves shell values and never copies credentials', () => {
        const text = 'BUNNY_STORAGE_KEY=test-external-value\nSHELL_VALUE=file-value\n';
        writeFileSync(external, text);
        writeFileSync(join(root, '.env.production'), 'LOCAL_ONLY=local\n');
        writeFileSync(join(work, '.env'), 'PARENT_ONLY=parent\n');
        const env = { RV_WEB_DEPLOY_ENV: external, SHELL_VALUE: 'shell-value' };
        expect(load(root, env)).toEqual({ RV_WEB_DEPLOY_ENV: external, SHELL_VALUE: 'shell-value', BUNNY_STORAGE_KEY: 'test-external-value' });
        expect(readFileSync(external, 'utf8')).toBe(text);
        expect(existsSync(join(root, '.env'))).toBe(false);
        expect(console.log).toHaveBeenCalledWith(`[deploy] credentials from ${external} (RV_WEB_DEPLOY_ENV)`);
        expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain('test-external-value');
      });

      it('names a missing explicit file even with a local fallback available', () => {
        writeFileSync(join(root, '.env.production'), 'LOCAL_ONLY=local\n');
        expect(() => load(root, { RV_WEB_DEPLOY_ENV: external })).toThrow(external);
      });

      it('loads production first, then fills missing or empty keys from .env', () => {
        writeFileSync(join(root, '.env.production'), 'VALUE=production\nEMPTY=\n');
        writeFileSync(join(root, '.env'), 'VALUE=local\nEMPTY=filled\n');
        expect(load(root, {})).toEqual({ VALUE: 'production', EMPTY: 'filled' });
      });

      it('accepts a checkout with no credential files', () => {
        expect(load(root, {})).toEqual({});
      });
    });
  }

  it('preserves the project publisher workspace-parent fallback', () => {
    writeFileSync(join(root, '.env'), 'VALUE=viewer\n');
    writeFileSync(join(work, '.env.production'), 'VALUE=parent\nPARENT_ONLY=available\n');
    expect(publishEnv(root, {})).toEqual({ VALUE: 'viewer', PARENT_ONLY: 'available' });
  });
});
