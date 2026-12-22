// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-folder-types — the TYPES of CONNECT-managed project folders (plan-2394 Phase 4).
 *
 * Types only, on purpose: the startup modules (`rv-local-filesystem.ts`, the project storage, the
 * folder backend) need to recognise a CONNECT folder handle and name its write expectation, and a
 * type import is erased from the bundle. Everything with a body (the HTTP client, the handle shim,
 * the list source) lives beside this file and is loaded on demand (tier-boundary 7).
 */

/**
 * What a write into a CONNECT folder expects to find (documents-projects 6). It travels to the server
 * as `If-None-Match: *` or `X-RV-Overwrite: any`; there is no default at the handle.
 */
export type ConnectWriteExpectation =
  | { kind: 'create' }
  | { kind: 'any' };

/** Metadata of one entry, from the tree route. `lastModified` in ms since the epoch, NaN when unknown. */
export interface ConnectEntryStat {
  kind: 'file' | 'directory';
  size: number;
  lastModified: number;
}

/**
 * The optional capability a CONNECT folder handle carries under the symbol
 * `Symbol.for('rv.connectFolder')` (plan-2394 §2.9). The seams check for it; a browser handle
 * does not have it and keeps the existing code path.
 *
 * Paths given to these methods are names INSIDE the directory the handle stands for.
 */
export interface ConnectFolderCapability {
  /** The linked-folder id (`lpf_…`) the handle belongs to. */
  readonly folderId: string;
  /** Hash of the folder's canonical path, from CONNECT's list (E12); '' when unknown. */
  readonly canonicalPathKey: string;
  /** This directory, relative to the linked folder root, slash-joined; '' for the root. */
  readonly path: string;
  /**
   * Write `body` to `filename` under `expectation`. Refuses with `ExpectationRequiredError` when no
   * expectation is given. A 412 rejects with a `ConnectFolderError` of code `PRECONDITION_FAILED`
   * and nothing is written afterwards (no rollback write).
   */
  write(filename: string, body: Blob, expectation: ConnectWriteExpectation | undefined, signal?: AbortSignal): Promise<{ revision: string }>;
  /**
   * Remove a file under an expectation. A missing file resolves; no
   * expectation is refused with `ExpectationRequiredError`.
   */
  remove(filename: string, expectation: ConnectWriteExpectation | undefined): Promise<void>;
  /** Size and modification time without downloading the body; null when absent. */
  stat(filename: string): Promise<{ size: number; lastModified: number } | null>;
  /** The whole file as a real `Blob`; null when absent. */
  readBlob(filename: string): Promise<Blob | null>;
  /**
   * The CONNECT implementations the startup seams dispatch to (plan-2394 M9): manifest write,
   * document write and delete, code-consent identity, raw-writer refusal. Root-relative paths.
   */
  readonly ops: ConnectFolderOps;
}

import type { ConnectFolderOps } from './connect-folder-ops';

/** A row of `GET /project-folders`, as the viewer uses it (plan-2394 §2.3). */
export interface ConnectProjectFolderRow {
  /** `lpf_…`, the address of the link in every route. */
  id: string;
  projectId: string;
  /** Raw manifest kind when supplied by CONNECT; null explicitly means no kind. */
  kind?: string | null;
  name: string;
  folderName: string;
  /** Hash of the canonical path (E12); the identity key, never a clear path. */
  canonicalPathKey: string;
  /**
   * The folder's path for display only (CONNECT 1.12.3+, same-origin loopback page; Thomas
   * 2026-12-02 relaxed the plan-2394 note "no clear path in the browser" for this). Absent on an
   * older CONNECT. Never used as identity, never stored.
   */
  path?: string;
  /** The folder has a `connect/` directory, whose configuration is NOT loaded (E13, F9). */
  hasConnectConfig: boolean;
  /** Computed by CONNECT from its current roots; `offline` is added by the viewer. */
  state: 'ready' | 'missing' | 'unapproved';
}

/** Where an opened folder project comes from (plan-2394 §2.3, §2.9 "Quellenidentität"). */
export type ProjectSourceKey = `handle:${string}` | `connect:${string}`;
