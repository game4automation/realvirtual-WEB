// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Implementation of `PluginContext.apiBridge(id).fetch()` (plan-2235).
 *
 * Kept out of `rv-plugin-context.ts` on purpose: the plugin context is on the
 * eager startup graph, this request path (and the CONNECT REST helpers it
 * pulls in) is not. `rv-plugin-context.ts` loads this module with `import()`
 * on the first `fetch()` / `json()` call.
 */

import { connectRestFetch, connectRestErrorMessage } from './connect-rest';
import { connectRestBaseUrl } from './historian-store';

/** Sends one GET request through the CONNECT RESTAPI interface `interfaceId`; throws on a non-ok answer. */
export async function apiBridgeFetch(interfaceId: string, path: string, init?: RequestInit): Promise<Response> {
  if (!path.startsWith('/')) throw new Error('API bridge path must start with "/".');
  if (init?.method !== undefined && init.method.toUpperCase() !== 'GET') {
    throw new Error('API bridge only supports GET requests.');
  }
  assertSafeApiBridgePath(path);
  const base = connectRestBaseUrl();
  const prefix = `/api-bridge/${encodeURIComponent(interfaceId)}/`;
  const url = `${base}${prefix.slice(0, -1)}${path}`;
  // The browser normalises the URL; it must still name this interface's bridge route on the CONNECT base.
  const expected = new URL(`${base}${prefix}`).pathname;
  if (!new URL(url).pathname.startsWith(expected)) throw new Error('API bridge path is invalid.');
  const response = await connectRestFetch(url, init);
  if (!response.ok) {
    throw new Error(await connectRestErrorMessage(response, true));
  }
  return response;
}

/**
 * Rejects bridge paths the URL parser or CONNECT could re-target: dot segments (also %2e-encoded),
 * empty segments ('//'), backslashes and encoded separators. Only the path part is checked; the
 * query string is passed through verbatim.
 */
function assertSafeApiBridgePath(path: string): void {
  const pathPart = path.split(/[?#]/, 1)[0];
  if (pathPart.includes('//') || pathPart.includes('\\') || /%(2f|5c)/i.test(pathPart)
    || pathPart.split('/').some((segment) => /^(\.|%2e){1,2}$/i.test(segment))) {
    throw new Error('API bridge path is invalid.');
  }
}
