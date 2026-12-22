// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2563 F10/F11 — what a RECEIVER of a model may not do with it.
 *
 * `SceneSettings.ShareEditLocked` / `ShareExportLocked` of the main model apply
 * only to a receiver (share boot, hosted delivery — `isReceiverDocument`) and
 * only behind the `share.modeLock` gate, exactly like `ShareLockMode` (F4). The
 * author's own project is never restricted.
 *
 * One document-bound state: set by the load after receiver detection, cleared
 * when a new logical document open begins. The edit half feeds the shared
 * view-lock overlay (`componentMutationRefusal`, `readOnlyInspector`, the
 * RvDocument op gate); the export half feeds `isSharedModelExportLocked`.
 *
 * This is a lock of the application and its commands, not copy protection: the
 * receiver's browser holds the model bytes.
 */

import { setDocumentEditLock } from '../rv-view-lock-policy';

export interface ReceiverRestrictions {
  /** F10: no model change at all (inspector, hierarchy, editor/planner, PLC code, MCP writes). */
  readonly edit: boolean;
  /** F11: no save/save as, export, re-share, copy into a project or library (MCP included). */
  readonly export: boolean;
}

export const NO_RECEIVER_RESTRICTIONS: ReceiverRestrictions = Object.freeze({ edit: false, export: false });

/** The one sentence a refused model change shows, in the UI and to an agent. */
export const RECEIVER_EDIT_REFUSAL = 'This shared model is locked: it cannot be changed.';

/** Workspaces that only exist to author; a model-locked receiver never enters them (unless locked into one). */
export const RECEIVER_EDIT_LOCKED_MODES = ['editor', 'planner'] as const;

/** Pure: only a receiver, only with the gate released, only a literal `true` locks. */
export function receiverRestrictionsOf(input: {
  receiver: boolean;
  released: boolean;
  settings?: { ShareEditLocked?: unknown; ShareExportLocked?: unknown } | null;
}): ReceiverRestrictions {
  if (!input.receiver || !input.released || !input.settings) return NO_RECEIVER_RESTRICTIONS;
  const edit = input.settings.ShareEditLocked === true;
  const exp = input.settings.ShareExportLocked === true;
  return edit || exp ? Object.freeze({ edit, export: exp }) : NO_RECEIVER_RESTRICTIONS;
}

let state: ReceiverRestrictions = NO_RECEIVER_RESTRICTIONS;
/** The logical document open the state belongs to (null = set directly, e.g. by a test). */
let ownerDocGen: number | null = null;
/** True while a receiver load runs: everything is locked until its own settings are known. */
let provisional = false;
const listeners = new Set<() => void>();

export function getReceiverRestrictions(): ReceiverRestrictions { return state; }
export function isReceiverEditLocked(): boolean { return state.edit; }
export function isReceiverExportLocked(): boolean { return state.export; }

export function subscribeReceiverRestrictions(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function install(next: ReceiverRestrictions): void {
  if (next.edit === state.edit && next.export === state.export) return;
  state = next.edit || next.export ? Object.freeze({ edit: next.edit, export: next.export }) : NO_RECEIVER_RESTRICTIONS;
  setDocumentEditLock(state.edit ? RECEIVER_EDIT_REFUSAL : null);
  for (const listener of [...listeners]) listener();
}

/** Install restrictions directly, without an owning open (tests, tools). */
export function setReceiverRestrictions(next: ReceiverRestrictions): void {
  ownerDocGen = null; provisional = false;
  install(next);
}

/**
 * A receiver load of open `docGen` starts: lock everything (fail-closed) until
 * {@link settleReceiverRestrictions} knows the model's own settings, so the root,
 * its bytes and plugin callbacks are never exposed unprotected. A second load of
 * an already settled open (internal reload) changes nothing.
 */
export function provisionReceiverRestrictions(docGen: number): void {
  if (ownerDocGen === docGen && !provisional) return;
  ownerDocGen = docGen; provisional = true;
  install({ edit: true, export: true });
}

/**
 * The load of open `docGen` finished. The first settle replaces the provisional
 * lock with the delivered model's restrictions; every later load of the SAME open
 * (internal reloads, which may lack the share provenance, or a root whose sharing
 * fields were edited meanwhile) can only add, never relax. Returns the result.
 */
export function settleReceiverRestrictions(docGen: number, next: ReceiverRestrictions, authoritative = true): ReceiverRestrictions {
  // Only a load that itself proved receiver status may replace the provisional full lock
  // (a provenance-free retry after a failed receiver load must not relax it).
  if (ownerDocGen === docGen && (!provisional || !authoritative)) {
    install({ edit: state.edit || next.edit, export: state.export || next.export });
  } else {
    ownerDocGen = docGen; provisional = false;
    install(next);
  }
  return state;
}

/** A new logical document open releases the previous document's restrictions. */
export function clearReceiverRestrictions(): void {
  setReceiverRestrictions(NO_RECEIVER_RESTRICTIONS);
}
