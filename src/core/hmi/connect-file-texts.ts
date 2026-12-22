// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * UI texts of the model's CONNECT file (plan-2284 §2.7; English, contract-plugins R7). Only the lazy
 * modules (`connect-file-sync`, `ConnectFileSection`) import this file — the startup path carries
 * none of it (bundle ratchet).
 */

import type { ConnectFileStatus } from './connect-file-status';

export const CONFIGURATION_LABEL = 'Configuration';

// Separate display copy: the existing composed strings below remain command contracts.
export const GATEWAY_ONLY_VALUE = 'CONNECT gateway only';
export const GATEWAY_VALUE = 'CONNECT gateway';
export const NONE_ACTIVE_VALUE = 'None active';
export const OTHER_SESSION_VALUE = 'Controlled by another session';
export const NOT_SAVED_IN_PROJECT = 'Not saved in project.';
export const GATEWAY_ONLY_READ_ONLY_NOTICE = 'Not saved in project. This project is read-only.';
export const HOST_CONFIG_NOTICE = 'Not from this project.';
export const PROJECT_FILE_LINKED_NOTICE = 'Linked to project file.';
export const PROJECT_FILE_READ_ONLY_NOTICE = 'Project file is read-only. Live changes are not saved to this file.';
export const SAVE_IN_PROJECT_LABEL = 'Save in project...';
export const RESOLVE_LABEL = 'Resolve...';

/** The explanation below a linked file's path, independent of its origin/value. */
export function connectFileSaveText(s: ConnectFileStatus, readOnly = s.readOnly): string {
  if (readOnly) return PROJECT_FILE_READ_ONLY_NOTICE;
  switch (s.state) {
    case 'not-saved': return `Not saved: ${s.reason ?? 'unknown reason'}`;
    case 'saving': return 'Saving...';
    case 'saved': return 'Saved';
    default: return '';
  }
}

export const GATEWAY_CHANGED_ELSEWHERE = 'Gateway was changed elsewhere';
export const FILE_CHANGED_ELSEWHERE = 'The project file was changed elsewhere';
export const PROJECT_READ_ONLY = 'Project is read-only';
export const READ_ONLY_NOTICE = 'Live changes are not saved — this project is read-only';
export const GATEWAY_DIFFERS = "Gateway configuration differs from the model's file";
export const LOAD_FROM_FILE_LABEL = 'Load from file';
/** Heading when CONNECT holds another model's gateway-only configuration. */
export const gatewayHeldByOther = (name: string): string => `CONNECT holds the configuration of "${name}"`;
/** Body: what loading this model's file does to that configuration. */
export const replacesOtherConfig = (name: string): string =>
  `Loading this model's file replaces it. It is stored only on this CONNECT gateway and is not saved in the project of "${name}".`;
export const KEEP_OTHER_REFUSED = "The configuration on CONNECT belongs to another model and is not saved into this model's file.";
export const KEEP_GATEWAY_LABEL = 'Keep gateway and save to file';
export const CANCEL_LABEL = 'Cancel';
export const CREDENTIALS_KEPT_NOTICE =
  'Credentials are kept on this gateway and are not stored in the project file';

/** The status line (F8): "Configuration: <path> · Saved" / "Saving…" / "Not saved: <reason>". */
export function connectFileStatusText(s: ConnectFileStatus): string | null {
  if (!s.pushMode || !s.path) return null;
  const head = `${CONFIGURATION_LABEL}: ${s.path}`;
  if (s.readOnly) return head;
  switch (s.state) {
    case 'saving': return `${head} · Saving…`;
    case 'saved': return `${head} · Saved`;
    case 'not-saved': return `${head} · Not saved: ${s.reason ?? 'unknown reason'}`;
    default: return head;
  }
}

/** Names the lease holder like the seat banner does, when CONNECT reported one. */
export function leaseHeldElsewhereText(base: string, holder: string | null, since: string | null): string {
  if (!holder) return base;
  const time = since ? new Date(since).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : null;
  return `${base.replace(/\.$/, '')} (${holder}${time ? `, since ${time}` : ''}).`;
}
