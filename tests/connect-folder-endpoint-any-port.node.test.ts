// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 E27 (Thomas 2026-12-01): CONNECT project folders work for every loopback page on any
 * port. A worktree page calls CONNECT's port under its own hostname (same-site), never another
 * loopback name (cross-site, refused by CONNECT). Non-loopback pages ask nothing (E7).
 */

import { describe, expect, it } from 'vitest';
import { connectFolderEndpoint } from '../src/core/project/connect/connect-project-folders';
import { ConnectFolderClient } from '../src/core/project/connect/connect-folder-client';

const page = (origin: string) => {
  const url = new URL(origin);
  return { origin: url.origin, hostname: url.hostname, protocol: url.protocol };
};

describe('connectFolderEndpoint (E27, any loopback port)', () => {
  it('keeps the same-origin case unchanged', () => {
    expect(connectFolderEndpoint(page('http://localhost:5100'), 'http://localhost:5100'))
      .toEqual({ ok: true, pageOrigin: 'http://localhost:5100', baseUrl: 'http://localhost:5100' });
  });

  it('lets a worktree port reach CONNECT on the page hostname', () => {
    expect(connectFolderEndpoint(page('http://localhost:8562'), 'http://localhost:5100'))
      .toEqual({ ok: true, pageOrigin: 'http://localhost:8562', baseUrl: 'http://localhost:5100' });
    expect(connectFolderEndpoint(page('http://127.0.0.1:9999'), 'http://localhost:5100'))
      .toEqual({ ok: true, pageOrigin: 'http://127.0.0.1:9999', baseUrl: 'http://127.0.0.1:5100' });
    expect(connectFolderEndpoint(page('http://localhost:8570'), 'http://127.0.0.1:5100'))
      .toEqual({ ok: true, pageOrigin: 'http://localhost:8570', baseUrl: 'http://localhost:5100' });
    expect(connectFolderEndpoint(page('http://[::1]:8570'), 'http://localhost:5100'))
      .toEqual({ ok: true, pageOrigin: 'http://[::1]:8570', baseUrl: 'http://[::1]:5100' });
  });

  it('asks nothing for a non-loopback page or gateway', () => {
    for (const [origin, gateway] of [
      ['https://web.realvirtual.io', 'http://localhost:5100'],
      ['http://localhost.evil.example:8562', 'http://localhost:5100'],
      ['http://localhost:8562', 'http://192.168.1.20:5100'],
      ['https://localhost:8562', 'http://localhost:5100'],
    ]) {
      expect(connectFolderEndpoint(page(origin), gateway)).toEqual({ ok: false, code: 'NOT_SAME_ORIGIN' });
    }
    expect(connectFolderEndpoint(page('http://localhost:8562'), 'not a url')).toEqual({ ok: false, code: 'NOT_SAME_ORIGIN' });
  });

  it('sends requests to the base URL with the page origin header', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const client = new ConnectFolderClient({
      pageOrigin: 'http://localhost:8562',
      baseUrl: 'http://localhost:5100',
      fetch: async (input, init) => {
        seen.push({ url: String(input), headers: init?.headers as Record<string, string> });
        return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
      },
    });
    await client.list().catch(() => undefined);
    expect(seen[0]?.url).toBe('http://localhost:5100/project-folders');
    expect(seen[0]?.headers['X-RV-Page-Origin']).toBe('http://localhost:8562');
    expect(seen[0]?.headers['X-RV-Project-Folders']).toBe('1');
  });
});
