// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Status of the model's CONNECT file (plan-2284 F8) and the config-write classification. Not on the
 * startup path: imported by the CONNECT panel / options window (loaded when opened) and by the lazy
 * `connect-file-sync.ts`.
 */

import { createStore } from './create-store';

export const PUSH_MODE_PROFILE_HINT = "Configuration comes from the model's project file";

/** Shared by the destination command and its UI; the command remains the write authority. */
export function isConnectProjectReadOnly(
  backend: { writable: boolean } | null,
  snapshot: { writable: boolean },
  document: { tier?: string } | undefined,
): boolean {
  return !backend?.writable || snapshot.writable === false || document?.tier === 'bundled';
}

/** `connect.configLoad` without `action` on a differing gateway (R2 #7). */
export interface ConnectConfigLoadConflict {
  conflict: true;
  document: string;
  ref: string;
  fileRevision: string;
  /** `<instance>:<revision>` */
  gatewayRevision: string;
  diffSummary: string;
  actions: Array<'load' | 'keep'>;
  keepDisabledReason?: string;
  /** The gateway holds ANOTHER model's configuration that exists only on CONNECT (nighttest
   *  2026-11-08): loading replaces it; keeping is never offered (it would copy that model's
   *  interfaces into this model's file). */
  otherDocument?: { projectId: string | null; documentId: string; name?: string };
}

export interface ConnectFileStatus {
  pushMode: boolean;
  path: string | null;
  documentId: string | null;
  readOnly: boolean;
  state: 'idle' | 'saving' | 'saved' | 'not-saved';
  reason: string | null;
  /** A leaving document's failed save remains visible when the next file links successfully. */
  previousSaveError?: string | null;
  refused: Array<{ interfaceId: string; reason: string }>;
  ignoredLogins: boolean;
  /** Writes refused until the file is loaded again (broken revision chain). */
  writesBlocked: string | null;
  conflict: ConnectConfigLoadConflict | null;
  loading: boolean;
}

const IDLE: ConnectFileStatus = {
  pushMode: false, path: null, documentId: null, readOnly: false, state: 'idle', reason: null,
  refused: [], ignoredLogins: false, writesBlocked: null, conflict: null, loading: false, previousSaveError: null,
};

const _status = createStore<ConnectFileStatus>({ ...IDLE });

export const getConnectFileStatus = (): ConnectFileStatus => _status.getSnapshot();
export const subscribeConnectFileStatus = (l: () => void): (() => void) => _status.subscribe(l);
export const setConnectFileStatus = (patch: Partial<ConnectFileStatus>): void => { _status.set(patch); };
export const resetConnectFileStatus = (): void => { _status.set({ ...IDLE }); };

/** A push-mode config write refused before it left (R2 #1). */
export class ConnectConfigWriteRefusedError extends Error {
  readonly code = 'push-mode-refused';
  constructor(message: string) {
    super(message);
    this.name = 'ConnectConfigWriteRefusedError';
  }
}

/** Config write? Reads, the rename preview and the discovery scan are not; profile routes are their own kind. */
export function classifyConfigWrite(path: string, method: string, body: unknown): 'config' | 'profile' | null {
  const m = method.toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return null;
  const p = path.split('?')[0];
  if (/^\/config\/interfaces\/[^/]+\/restart$/.test(p)) return null;
  if (p.startsWith('/config/profiles')) return 'profile';
  if (p === '/config/signals/rename') {
    try {
      if (typeof body === 'string' && (JSON.parse(body) as { preview?: unknown }).preview === true) return null;
    } catch { /* not JSON: a write */ }
    return 'config';
  }
  if (p === '/config' || p.startsWith('/config/')) return 'config';
  if (p === '/api/codesys4/source') return 'config';
  return /^\/discover\/[^/]+\/bind$/.test(p) ? 'config' : null;
}

export type ConnectFileSettleResult = { ok: true } | { ok: false; reason: string };
