// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The shared CONNECT transport with a FormData body (plan-2479, gate #4): the browser must write the
 * multipart Content-Type with its boundary, so the wrapper may not force the JSON one. Runs through the
 * REAL connectRestFetch / connectRestHeaders; only the network (`fetch`) is replaced.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectRestFetch, connectRestHeaders } from '../src/core/hmi/connect-rest';

afterEach(() => vi.restoreAllMocks());

function captureFetch() {
  const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}', { status: 200 }));
  return () => spy.mock.calls.at(-1)![1] as RequestInit;
}

describe('connect-rest FormData transport', () => {
  it('does not set a Content-Type for a FormData body, so the browser can add the boundary', async () => {
    const last = captureFetch();
    const form = new FormData();
    form.append('request', '{"prompt":"x"}');
    form.append('file:1', new Blob(['hello'], { type: 'text/plain' }), 'a.txt');
    await connectRestFetch('http://localhost:5100/ai/prompt', { method: 'POST', body: form });

    const init = last();
    expect(init.body).toBe(form);
    expect(new Headers(init.headers).has('Content-Type')).toBe(false);

    // What the browser then makes of it: multipart with a boundary, carrying both parts.
    const request = new Request('http://localhost:5100/ai/prompt', init);
    expect(request.headers.get('Content-Type')).toMatch(/^multipart\/form-data; boundary=.+/);
    const wire = await request.text();
    expect(wire).toContain('name="request"');
    expect(wire).toContain('name="file:1"; filename="a.txt"');
  });

  it('keeps every other header of the caller next to the multipart body', async () => {
    const last = captureFetch();
    await connectRestFetch('http://localhost:5100/ai/prompt', {
      method: 'POST', headers: { Accept: 'application/x-ndjson' }, body: new FormData(),
    });
    const headers = new Headers(last().headers);
    expect(headers.get('Accept')).toBe('application/x-ndjson');
    expect(headers.has('Content-Type')).toBe(false);
  });

  it('leaves JSON requests unchanged: Content-Type defaults to application/json', async () => {
    const last = captureFetch();
    await connectRestFetch('http://localhost:5100/config', { method: 'PUT', body: '{}' });
    expect(new Headers(last().headers).get('Content-Type')).toBe('application/json');
    await connectRestFetch('http://localhost:5100/health');
    expect(new Headers(last().headers).get('Content-Type')).toBe('application/json');
  });

  it('a caller-supplied Content-Type still wins for non-FormData bodies', () => {
    const headers = connectRestHeaders({ body: 'a,b', headers: { 'Content-Type': 'text/csv' } });
    expect(headers.get('Content-Type')).toBe('text/csv');
  });
});
