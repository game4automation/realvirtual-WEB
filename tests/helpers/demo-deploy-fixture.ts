// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { collectLocalFiles } from '../../scripts/_bunny-lib.mjs';
import { glbWithNodeExtras } from '../fixtures/library-trim/library-trim-fixture';
import { stagedDocumentFetch } from './staged-document-fetch';

export type FetchReply = { ok: boolean; status: number; headers?: { get(name: string): string | null }; text(): Promise<string>; json(): Promise<unknown> };
export const reply = (status: number, body: unknown = [], headers: Record<string, string> = {}): FetchReply => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  json: async () => { if (typeof body === 'string') throw new SyntaxError('Unexpected token'); return body; },
});

/** Shared demo deploy staging, transport stubs, and lifecycle for integration tests. */
export function createDemoDeployFixture() {
  let work: string;
  let privateRoot: string;
  let workspaceRoot: string;
  let distDir: string;
  const model = 'models/cell.glb';
  const cfg = { storageZone: 'z', region: 'storage.bunnycdn.com', storageKey: 'K', accountKey: '', pullZoneId: '', remotePath: '', googleAnalyticsId: '', newsApiUrl: '' };
  const opts = { path: 'dev', demo: true, force: true, skipProbe: true, noSmoke: true };
  const okProbe = async () => ({ ok: true, findings: [], checks: [] });
  let puts: string[];

  function put(root: string, rel: string, bytes: string | Uint8Array) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), bytes);
  }
  function fixture(marked = true) {
    const root = join(privateRoot, 'projects/sample-cell');
    put(root, 'project.json', JSON.stringify({
      schemaVersion: 2, id: 'prj_sample', code: 'sample-cell', name: 'Sample project',
      distribution: { demo: marked }, libraries: [], unknownField: { preserved: true },
      documents: [{ id: 'doc_cell', name: 'Sample cell', path: model }],
      settings: { start: { document: 'doc_cell', mode: 'hmi' } },
    }));
    put(root, model, glbWithNodeExtras([{}]));
    return root;
  }
  function fakeGit(dirty = '') {
    const tracked = collectLocalFiles(privateRoot).map((file) => file.rel);
    return vi.fn((args: string[], cwd: string) => {
      expect(cwd).toBe(privateRoot);
      return { status: 0, stdout: args[0] === 'ls-files'
        ? tracked.filter((rel) => rel.startsWith(`${args.at(-1)}/`)).map((rel) => `${rel}\0`).join('') : dirty };
    });
  }
  function snapshot(root: string) {
    return collectLocalFiles(root).map((file) => [file.rel, readFileSync(file.abs).toString('base64')]);
  }
  function staging() {
    put(distDir, 'index.html', '<html><head></head><body></body></html>');
    put(distDir, 'settings.json', '{}');
    //! A curated bundled project exercises both the allowlist and manifest guard.
    put(distDir, 'demo-realvirtual/project.json', JSON.stringify({
      documents: [{ id: 'doc_demo', name: 'Demo', path: 'models/DemoRealvirtual.glb' }],
    }));
    put(distDir, 'demo-realvirtual/models/DemoRealvirtual.glb', glbWithNodeExtras([{}]));
    return { workspaceRoot, distDir };
  }
  function deps(extra = {}) {
    return {
      releaseMarker: null, privateRoot, git: fakeGit(), stageAndBuild: vi.fn(staging), fetchImpl: stagedDocumentFetch(() => distDir),
      generateFeatures: vi.fn(), reportPhase: vi.fn(), sleep: async () => {},
      acquireLock: async () => ({ release: async () => {} }), ...extra,
    };
  }
  function setup() {
    work = mkdtempSync(join(tmpdir(), 'rv2331-deploy-'));
    privateRoot = join(work, 'private');
    workspaceRoot = join(work, 'workspace');
    distDir = join(workspaceRoot, 'realvirtual-web/dist');
    mkdirSync(privateRoot);
    put(workspaceRoot, 'realvirtual-web/public/source.txt', 'staging source');
    puts = [];
    vi.stubEnv('RV_KEEP_STAGING', '1');
    vi.stubEnv('RV_SEO', '0');
    vi.stubEnv('RV_SIGN_PRIVATE_KEY', '');
    vi.stubEnv('RV_PUBLIC_MODEL_PREFIX', '');
    vi.stubEnv('RV_DEPLOY_PREPUBLISH_TIMEOUT_SECONDS', '');
    vi.stubEnv('RV_DEPLOY_CONCURRENCY', '2');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { method: string }) => {
      if (init.method === 'PUT') puts.push(new URL(url).pathname.replace(/^\/z\/dev\//, ''));
      return reply(init.method === 'GET' ? 404 : 201);
    }));
    return { work, privateRoot, workspaceRoot, distDir, puts };
  }
  function cleanup() {
    vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  }

  return { model, cfg, opts, okProbe, put, fixture, fakeGit, snapshot, deps, setup, cleanup };
}
