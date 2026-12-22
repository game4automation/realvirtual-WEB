// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-folder-errors — named failures of CONNECT-managed project folders (plan-2394 Phase 4).
 *
 * Startup code recognises these by `name` and `code`, never by `instanceof`, so it never has to
 * import this module (tier-boundary 7). Every code the server answers with maps to a sentence a
 * user can act on.
 */

/** Codes the file routes answer with, plus the ones the viewer adds itself. */
export type ConnectFolderErrorCode =
  | 'LOCKED' | 'BUSY' | 'INVALID_EXPECTATION' | 'LICENSE_REQUIRED' | 'MANAGED_BY_CONNECT'
  | 'NOT_FOUND' | 'UNSUPPORTED' | 'UNAPPROVED' | 'FORBIDDEN' | 'INVALID_PATH' | 'NOT_EMPTY'
  | 'PRECONDITION_FAILED' | 'PRECONDITION_REQUIRED' | 'TOO_LARGE'
  // Viewer-side:
  | 'OFFLINE' | 'TREE_INCOMPLETE' | 'IPV6_LOOPBACK' | 'NOT_SAME_ORIGIN' | 'HTTP_ERROR';

const MESSAGES: Record<ConnectFolderErrorCode, string> = {
  LOCKED: 'A file of this CONNECT project is in use, or CONNECT is updating its folder list. Try again in a moment.',
  BUSY: 'CONNECT is busy. Try again in a moment.',
  INVALID_EXPECTATION: 'CONNECT refused the write because it did not state a valid expectation.',
  LICENSE_REQUIRED: 'Register this CONNECT installation to open its project folders.',
  MANAGED_BY_CONNECT: 'CONNECT manages this file for its running project, so it cannot be changed here.',
  NOT_FOUND: 'The file was not found in the CONNECT project folder.',
  UNSUPPORTED: 'This CONNECT does not support project folders.',
  UNAPPROVED: 'The approved root of this project was removed in CONNECT. Approve it again in the CONNECT tray.',
  FORBIDDEN: 'CONNECT refused access to this project folder from this page.',
  INVALID_PATH: 'CONNECT refused an unsafe file path.',
  NOT_EMPTY: 'The folder is not empty.',
  PRECONDITION_FAILED: 'The target file already exists. Nothing was written.',
  PRECONDITION_REQUIRED: 'CONNECT refused the write because it stated no expectation.',
  TOO_LARGE: 'The file is larger than CONNECT accepts.',
  OFFLINE: 'CONNECT does not answer.',
  TREE_INCOMPLETE: 'CONNECT listed this project folder only partly (too many entries, or the listing was cut off). The project cannot be scanned completely.',
  IPV6_LOOPBACK: 'CONNECT project folders are not available on [::1]. Open the viewer on localhost or 127.0.0.1.',
  NOT_SAME_ORIGIN: 'CONNECT project folders are only available on a page opened from this computer (localhost, 127.0.0.1 or [::1]).',
  HTTP_ERROR: 'CONNECT answered with an unexpected error.',
};

/** The sentence for a code. */
export function connectFolderMessage(code: ConnectFolderErrorCode): string {
  return MESSAGES[code];
}

/** A failure of a CONNECT folder request. `name` is `ConnectFolderError` (startup code checks that). */
export class ConnectFolderError extends Error {
  constructor(
    readonly code: ConnectFolderErrorCode,
    readonly status: number,
    message = MESSAGES[code],
    readonly currentRevision?: string,
  ) {
    super(message);
    this.name = 'ConnectFolderError';
  }

  /** LOCKED and BUSY are worth a bounded retry; nothing else is. */
  get retryable(): boolean {
    return this.code === 'LOCKED' || this.code === 'BUSY';
  }
}

/** A write into a CONNECT folder without an expectation (plan-2394 §2.9, documents-projects 6). */
export class ExpectationRequiredError extends Error {
  constructor() {
    super('A write into a CONNECT project folder needs an explicit expectation ("create" or "any").');
    this.name = 'ExpectationRequiredError';
  }
}

// The raw-writer refusal (E15) is `connectRawWriteRefusal()` in connect-folder-ops.ts, reached by the
// raw writers through the capability, so they never import this on-demand file.

