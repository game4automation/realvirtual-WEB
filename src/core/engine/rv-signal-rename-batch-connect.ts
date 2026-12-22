// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalRenameEnvironment } from './rv-signal-rename-coordinator';
import { isReleased } from '../rv-release-gate';

/** Written to the journal BEFORE every call, including inverse calls. */
export interface SignalRenamePairMove {
  state: 'open' | 'applied' | 'unknown';
  operationId?: string;
  revisionBefore?: string | null;
  revisionAfter?: string | null;
}

export interface SignalRenameJournalPair {
  oldName: string;
  newName: string;
  forward: SignalRenamePairMove;
  backward: SignalRenamePairMove;
}

export type BatchConnectResult =
  | { kind: 'applied'; revision: string | null }
  | { kind: 'failed-after-persist' }
  | { kind: 'rejected'; reason: string }
  | { kind: 'unknown' };

/** One pair move with revision checking and the gateway's lost-answer protocol. */
export async function moveSignalRenamePair(
  env: SignalRenameEnvironment, pair: SignalRenameJournalPair, reverse: boolean,
  revision: string | null, operationId: string,
): Promise<BatchConnectResult> {
  if (!isReleased('signals.placementLocal')) return { kind: 'rejected', reason: 'Placement-local signal rename is not released.' };
  const [from, to] = reverse ? [pair.newName, pair.oldName] : [pair.oldName, pair.newName];
  const leg = reverse ? pair.backward : pair.forward;
  Object.assign(leg, { state: 'open', operationId, revisionBefore: revision, revisionAfter: undefined });
  const port = env.connect;
  if (!port) return { kind: 'rejected', reason: 'CONNECT is not available.' };
  // After failed-after-persist or a resolved lost reply, the revision is unknown.
  // Preview without mutation, and echo precisely that revision on the apply.
  if (revision === null) {
    try {
      const preview = await port.renameSignal(from, to, null, true, null);
      if (preview.kind !== 'ok') return { kind: 'rejected', reason: `CONNECT dry run failed (${preview.kind}).` };
      revision = preview.result.renameRevision ?? null;
      leg.revisionBefore = revision;
    } catch (e) { return { kind: 'rejected', reason: `CONNECT is not reachable: ${String(e)}` }; }
  }
  let result;
  try { result = await port.renameSignal(from, to, revision, false, operationId); }
  catch { result = { kind: 'error' as const, message: 'CONNECT did not answer.' }; }
  if (result.kind === 'ok') {
    leg.state = 'applied'; leg.revisionAfter = result.result.renameRevision ?? null;
    return { kind: 'applied', revision: leg.revisionAfter };
  }
  if (result.kind === 'failed-after-persist') { leg.state = 'applied'; return { kind: result.kind }; }
  if (result.kind === 'revision-mismatch') return { kind: 'rejected', reason: 'The CONNECT configuration changed since the preview — plan the rename again.' };
  if (result.kind === 'name-collision') return { kind: 'rejected', reason: `CONNECT already has a signal named "${to}".` };
  if (result.kind === 'validation') return { kind: 'rejected', reason: `CONNECT rejected the rename: ${result.detail}` };
  if (result.kind === 'unsupported') return { kind: 'rejected', reason: 'This CONNECT version cannot rename signals — update CONNECT.' };
  const poll = env.statusPoll ?? { attempts: 5, delayMs: 400 };
  const sleep = env.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  for (let i = 0; i < poll.attempts; i++) {
    let status = null;
    try { status = await port.fetchStatus(operationId); } catch { /* outcome remains unknown */ }
    if (status === 'committed') { leg.state = 'applied'; return { kind: 'applied', revision: null }; }
    if (status === 'failed-after-persist') { leg.state = 'applied'; return { kind: 'failed-after-persist' }; }
    if (status === 'rejected') return { kind: 'rejected', reason: 'CONNECT rejected the rename.' };
    if (i < poll.attempts - 1) await sleep(poll.delayMs);
  }
  leg.state = 'unknown';
  return { kind: 'unknown' };
}
