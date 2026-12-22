// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * A missing catalog must read as "not found", not as a JSON parse error
 * (nighttest 2026-11-08: a dev server / SPA host answers a missing
 * `/_tmp/interroll/catalog.json` with index.html and status 200, and the
 * library panel showed "Unexpected token '<', "<!DOCTYPE"… is not valid JSON").
 */
import { describe, it, expect } from 'vitest';
import { parseCatalogResponse } from '../src/core/library/library-store';

const URL = '/_tmp/interroll/catalog.json';

describe('parseCatalogResponse', () => {
  it('an HTML answer (SPA fallback) is "Library not found"', () => {
    const r = parseCatalogResponse('<!DOCTYPE html><html><body></body></html>', 'text/html', URL);
    expect(r).toEqual({ ok: false, error: `Library not found: ${URL}` });
  });

  it('detects the HTML body even without a content type', () => {
    const r = parseCatalogResponse('\n  <!doctype html><html></html>', null, URL);
    expect(r).toEqual({ ok: false, error: `Library not found: ${URL}` });
  });

  it('a non-JSON body names the url instead of the parser message', () => {
    const r = parseCatalogResponse('entries: []', 'application/json', URL);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toBe(`Library catalog is not valid JSON: ${URL}`);
      expect(r.error).not.toMatch(/Unexpected token/);
    }
  });

  it('JSON without an entries array stays "Invalid catalog format"', () => {
    expect(parseCatalogResponse('{"name":"x"}', 'application/json', URL)).toEqual({ ok: false, error: 'Invalid catalog format' });
    expect(parseCatalogResponse('null', 'application/json', URL)).toEqual({ ok: false, error: 'Invalid catalog format' });
  });

  it('a valid catalog parses (any JSON-ish content type, also text/plain)', () => {
    const body = JSON.stringify({ version: '1.0', name: 'T', entries: [] });
    const r = parseCatalogResponse(body, 'text/plain;charset=UTF-8', URL);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.data.entries).toEqual([]);
  });
});
