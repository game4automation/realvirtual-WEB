// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2284 Restrisiko / R2 #1 — every config writer of connect-store passes the push-mode hook.
 *
 * The hook sits in ONE door, `_gatewayFetch` (and `_fetchJson`, which uses it). A writer that calls
 * `connectRestFetch` or `fetch` directly on a `/config*` or `/discover/{id}/bind` route with a write
 * method would bypass `If-Match` and the write-back — this source scan fails on it.
 * Exception (plan-2340, owner decision 2026-11-17): interface removal reaches CONNECT even when
 * file guards refuse; its registry command owns the subsequent save and partial result.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CONNECT_STORE_SOURCE_FILES, readConnectStoreSourceFiles, readConnectStoreSources } from './helpers/connect-store-sources';

import { readConnectPanelSourceFiles } from './helpers/connect-panel-sources';
import { connectPanelAbsenceViolations } from './helpers/connect-panel-contract';

const PANEL_SOURCES = readConnectPanelSourceFiles();
const SOURCES = readConnectStoreSourceFiles();
const SRC = readConnectStoreSources().replace(/\r\n/g, '\n');

function forbiddenWriters(sources: Record<string, string>): string[] {
  const offenders: string[] = [];
  for (const [file, source] of Object.entries(sources)) {
    const lines = source.replace(/\r\n/g, '\n').split('\n');
    lines.forEach((line, i) => {
      const m = /\b(connectRestFetch|fetch)\(\s*(`[^`]*`)?/.exec(line);
      if (!m || /_gatewayFetch|function connectRestFetch/.test(line)) return;
      if (/^\s*(\*|\/\/)/.test(line)) return;
      // The URL may sit on the next line.
      const urlText = m[2] ?? lines[i + 1] ?? '';
      const path = /\$\{[^}]+\}([^`$]*)/.exec(urlText)?.[1] ?? '';
      if (!(path.startsWith('/config') || /^\/discover\/.*bind/.test(path))) return;
      const window = lines.slice(i, i + 5).join('\n');
      const method = /method:\s*'([A-Z]+)'/.exec(window)?.[1] ?? 'GET';
      // The push-mode hook's own whole-config transport already owns If-Match and write-back.
      // Allow its two existing revision-checked PUTs, never an ops module or another route.
      if (file.endsWith('/connect-file-sync.ts') && path === '/config' && method === 'PUT'
        && window.includes("'If-Match': _ifMatch(rev)")) return;
      // Only the remove helper's DELETE may bypass the file hook; other writers stay guarded.
      if (file.endsWith('/connect-config-ops.ts') && path === '/config/interfaces/' && method === 'DELETE'
        && i > lines.findIndex(l => l.startsWith('export async function removeInterface('))
        && i < lines.findIndex(l => l.startsWith('export async function fetchMirrors('))) return;
      if (method !== 'GET') offenders.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  return offenders;
}

describe('connect-store config writers are hooked (plan-2284)', () => {
  it('no direct connectRestFetch / fetch writes to a config route', () => {
    expect(forbiddenWriters(SOURCES)).toEqual([]);
  });

  it.each(CONNECT_STORE_SOURCE_FILES)('detects a forbidden writer injected into %s', (file) => {
    const writer = "\nconnectRestFetch(`${baseUrl}/config/interfaces`, { method: 'PUT' });\n";
    const offenders = forbiddenWriters({ ...SOURCES, [file]: SOURCES[file] + writer });
    expect(offenders.some((offender) => offender.startsWith(`${file}:`))).toBe(true);
  });
  it('detects a direct interface DELETE outside the remove helper', () => {
    const file = 'src/core/hmi/connect-config-ops.ts';
    const writer = "\nconnectRestFetch(`${baseUrl}/config/interfaces/${id}`, { method: 'DELETE' });\n";
    expect(forbiddenWriters({ [file]: SOURCES[file] + writer })).toHaveLength(1);
  });

  it('the door exists and the write helpers use it', () => {
    expect(SRC).toMatch(/const _gatewayFetch = /);
    expect(SRC).toMatch(/async function _fetchJson<T>[\s\S]{0,200}_gatewayFetch\(/);
    expect(SRC).toMatch(/resp = await _gatewayFetch\(`\$\{baseUrl\}\/config\/ops`/);
  });
});


it('every add surface uses the registered preparation and direct add requires its captured context', () => {
  const panel = Object.values(PANEL_SOURCES).join('\n');
  const udp = readFileSync(resolve(__dirname, '../src/core/hmi/connect-sew-udp-import.tsx'), 'utf8');
  const command = readFileSync(resolve(__dirname, '../src/core/hmi/connect-file-sync.ts'), 'utf8');
  expect(connectPanelAbsenceViolations(PANEL_SOURCES, 'directAdd')).toEqual([]);
  expect(panel.match(/creation\.create\(/g)!.length).toBeGreaterThanOrEqual(5);
  expect(udp).toContain('creation.create()');
  expect(SRC).toContain('preparedContext !== context');
  expect(command).toContain('await addInterface(args.interface, context)');
});

it('the shared REST door retains revision headers and supplies the held lease to all protected routes', () => {
  const rest = readFileSync(resolve(__dirname, '../src/core/hmi/connect-rest.ts'), 'utf8');
  expect(rest).toContain("headers.set('X-Connect-Lease', lease)");
  expect(rest).toContain("path.startsWith('/config')");
  expect(rest).toContain("path.startsWith('/signals')");
  expect(rest).toContain('connectMutationRefusal()');
});
