// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-project-folders — the list source "CONNECT" for the Projects dashboard and the MCP
 * project tools (plan-2394 Phase 4, §2.6, §2.7).
 *
 * Loaded on demand (`import()`), never by startup code (tier-boundary 7). It answers which project
 * folders the local CONNECT has linked and opens one as a directory-handle shim — no file dialog,
 * no permission prompt, nothing stored in IndexedDB, no `rv-project/linked` entry.
 *
 * The routes answer every loopback page on any port (§2.8 as changed by E27, Thomas 2026-12-01): a
 * page CONNECT serves, and a page on another local port (a worktree Vite) when the configured gateway
 * is also loopback. Such a page calls CONNECT's port under its OWN hostname, because `localhost`,
 * `127.0.0.1` and `[::1]` are different sites and CONNECT refuses `cross-site`. A page that is not
 * loopback asks nothing at all (a hosted page, E7).
 */

import { checkProjectOpen } from '../project-store-open-owner';
import { getConnectSnapshot } from '../../hmi/connect-state';
import { ConnectFolderClient, CONNECT_DEADLINES } from './connect-folder-client';
import { createConnectDirectoryHandle } from './connect-directory-handle';
import { ConnectFolderError, type ConnectFolderErrorCode } from './connect-folder-errors';
import type { ConnectProjectFolderRow, ProjectSourceKey } from './connect-folder-types';
import { canonicalNameOf } from '../rv-project-types';
import { linkChoiceHref, ProjectLinkError, type LinkChoice } from '../rv-project-link-error';

export type { ConnectProjectFolderRow } from './connect-folder-types';

/** What the list source found. */
export type ConnectFolderListResult =
  /** CONNECT answered: these are its linked folders (states as CONNECT computed them). */
  | { status: 'available'; rows: ConnectProjectFolderRow[] }
  /** The gateway is this page's origin but did not answer: rows the viewer knew turn `offline`. */
  | { status: 'offline' }
  /** Not applicable here (not a loopback page, no such route, an old CONNECT, not registered). */
  | { status: 'unavailable'; code: ConnectFolderErrorCode; message: string };

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Where the routes are (`baseUrl`), or why there are none for this page. */
export function connectFolderEndpoint(
  loc: Pick<Location, 'origin' | 'hostname' | 'protocol'> | null = typeof location === 'undefined' ? null : location,
  serverUrl: string = getConnectSnapshot().serverUrl,
): { ok: true; pageOrigin: string; baseUrl: string } | { ok: false; code: ConnectFolderErrorCode } {
  if (!loc) return { ok: false, code: 'NOT_SAME_ORIGIN' };
  let gateway: URL;
  try {
    gateway = new URL(serverUrl);
  } catch {
    return { ok: false, code: 'NOT_SAME_ORIGIN' };
  }
  if (gateway.origin === loc.origin) return { ok: true, pageOrigin: loc.origin, baseUrl: loc.origin };
  // E27: a loopback page on another port reaches a loopback CONNECT on CONNECT's port, under the
  // page's own hostname (same-site; another loopback name would be cross-site and refused).
  if (loc.protocol === 'http:' && gateway.protocol === 'http:'
    && LOOPBACK_HOSTNAMES.has(loc.hostname) && LOOPBACK_HOSTNAMES.has(gateway.hostname)) {
    return { ok: true, pageOrigin: loc.origin, baseUrl: `http://${loc.hostname}${gateway.port ? `:${gateway.port}` : ''}` };
  }
  return { ok: false, code: 'NOT_SAME_ORIGIN' };
}

let _client: ConnectFolderClient | null = null;
let _clientBase = '';

/** The client for this page, or the named reason there is none. Tests inject one. */
export function connectFolderClient(): ConnectFolderClient | ConnectFolderError {
  if (_override) return _override;
  const endpoint = connectFolderEndpoint();
  if (!endpoint.ok) return new ConnectFolderError(endpoint.code, 0);
  if (!_client || _clientBase !== endpoint.baseUrl) {
    _client = new ConnectFolderClient({ pageOrigin: endpoint.pageOrigin, baseUrl: endpoint.baseUrl });
    _clientBase = endpoint.baseUrl;
  }
  return _client;
}

let _override: ConnectFolderClient | null = null;
/** Test seam: answer every request through this client. `null` restores the real one. */
export function _setConnectFolderClientForTests(client: ConnectFolderClient | null): void {
  _override = client;
}

/** List CONNECT's linked project folders. Never throws. */
export async function loadConnectProjectFolders(signal?: AbortSignal): Promise<ConnectFolderListResult> {
  const client = connectFolderClient();
  if (client instanceof ConnectFolderError) return { status: 'unavailable', code: client.code, message: client.message };
  try {
    return { status: 'available', rows: await client.list(signal) };
  } catch (error) {
    if (error instanceof ConnectFolderError) {
      if (error.code === 'OFFLINE') return { status: 'offline' };
      return { status: 'unavailable', code: error.code, message: error.message };
    }
    // A page whose origin answers something that is not this route (an SPA fallback, HTML): no CONNECT.
    return { status: 'unavailable', code: 'UNSUPPORTED', message: 'This CONNECT does not support project folders.' };
  }
}

/** The source key of a CONNECT link (plan-2394 §2.3). */
export function connectSourceKey(folderId: string): ProjectSourceKey {
  return `connect:${folderId}`;
}

/** Open one linked folder as a directory handle (shim). Throws the named reason when unavailable. */
export function openConnectFolderHandle(
  row: Pick<ConnectProjectFolderRow, 'id' | 'folderName' | 'name'> & Partial<Pick<ConnectProjectFolderRow, 'canonicalPathKey'>>,
): FileSystemDirectoryHandle {
  const client = connectFolderClient();
  if (client instanceof ConnectFolderError) throw client;
  return createConnectDirectoryHandle(client, row.id, row.folderName || row.name || row.id, {
    canonicalPathKey: row.canonicalPathKey ?? '',
  });
}

/** The handle shim of a link CONNECT lists as `ready`, or null (offline, gone, not approved). */
export async function connectFolderHandleFor(folderId: string): Promise<FileSystemDirectoryHandle | null> {
  const row = await findConnectProjectFolder(folderId);
  return row && row.state === 'ready' ? openConnectFolderHandle(row) : null;
}

/**
 * The handle shim of a CONNECT link, or null when CONNECT does not list it as `ready` (plan-2394).
 * The CONNECT module loads on demand, on a user's open or the after-boot restore, never in the boot
 * itself (tier-boundary 7, M4). Not in the embed build.
 */
export async function openConnectProject(
  store: Pick<import('../project-store').ProjectStore, 'openProjectFolder'>,
  folderId: string,
  opts: import('../project-store').OpenProjectOptions,
  report: (message: string) => void,
): Promise<boolean> {
  checkProjectOpen(opts.openContext);
  const handle = await connectFolderHandleFor(folderId).catch((e: unknown) => e as Error);
  checkProjectOpen(opts.openContext);
  if (!handle || handle instanceof Error) {
    report(handle instanceof Error ? handle.message : 'CONNECT does not list this project folder (any more).');
    return false;
  }
  return store.openProjectFolder(handle, { ...opts, skipPermissionRequest: true });
}

/** Find one row by its link id; null when CONNECT does not list it (or is not available). */
export async function findConnectProjectFolder(folderId: string): Promise<ConnectProjectFolderRow | null> {
  const listed = await loadConnectProjectFolders();
  return listed.status === 'available' ? listed.rows.find(r => r.id === folderId) ?? null : null;
}

/** The ready folders as error-card choices (plan-2677 F5), by manifest project id. */
export function connectFolderChoices(rows: readonly ConnectProjectFolderRow[]): LinkChoice[] {
  const seen = new Set<string>();
  return rows.filter(r => r.state === 'ready' && !seen.has(r.projectId) && seen.add(r.projectId))
    .map(r => ({ label: r.name || r.folderName || r.projectId, href: linkChoiceHref(r.projectId) }));
}

/**
 * Explicit URL selection only. Never restore another project or prompt during boot.
 * `required` (`?source=connect`, plan-2677 F8): CONNECT is the only source, so "no such folder" and
 * "no CONNECT here" are errors with the ready folders as choices instead of `null`.
 * `listed` receives the rows CONNECT answered with, for the caller's own error card.
 */
export async function resolveConnectProjectFolder(
  value: string,
  deps: {
    load?: typeof loadConnectProjectFolders;
    open?: typeof openConnectFolderHandle;
    timeoutMs?: number;
    required?: boolean;
    listed?: (rows: readonly ConnectProjectFolderRow[]) => void;
  } = {},
): Promise<FileSystemDirectoryHandle | null> {
  const timeoutMs = deps.timeoutMs ?? CONNECT_DEADLINES.listMs;
  const controller = new AbortController();
  const timeout = () => new ProjectLinkError('connect-timeout', `CONNECT did not answer within ${timeoutMs} ms. Open the project overview to try again.`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const listed = await Promise.race([
      (deps.load ?? loadConnectProjectFolders)(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { reject(timeout()); controller.abort(); }, timeoutMs);
      }),
    ]);
    if (listed.status === 'offline') throw timeout();
    if (listed.status === 'unavailable') {
      if (listed.code === 'UNAPPROVED' || listed.code === 'FORBIDDEN') {
        throw new ProjectLinkError('folder-permission', listed.message);
      }
      if (deps.required) throw new ProjectLinkError('project-not-found', `Project "${value}" is not linked in CONNECT: ${listed.message}`);
      return null;
    }
    deps.listed?.(listed.rows);
    const choices = connectFolderChoices(listed.rows);
    const title = choices.length ? 'Projects linked in CONNECT:' : '';
    // Exact identities win; slug input uses the same canonical-name rule as linked projects.
    let matches = listed.rows.filter(row => row.id === value || row.projectId === value);
    if (!matches.length) {
      const slug = value.trim().toLowerCase();
      matches = listed.rows.filter(row => row.folderName.toLowerCase() === slug || canonicalNameOf(row.name) === slug);
    }
    if (matches.length > 1) throw new ProjectLinkError('project-ambiguous', `Project "${value}" is ambiguous in CONNECT. Use its CONNECT folder id.`);
    const row = matches[0];
    if (!row) {
      if (deps.required) throw new ProjectLinkError('project-not-found', `Project "${value}" is not linked in CONNECT.`, choices, title);
      return null;
    }
    if (row.state === 'unapproved') throw new ProjectLinkError('folder-permission', `Folder permission is missing for project "${value}". Open the project overview to grant access in CONNECT.`);
    if (row.state !== 'ready') throw new ProjectLinkError('project-not-found', `Project "${value}" is missing from its CONNECT folder.`, choices, title);
    return (deps.open ?? openConnectFolderHandle)(row);
  } finally {
    clearTimeout(timer);
  }
}
