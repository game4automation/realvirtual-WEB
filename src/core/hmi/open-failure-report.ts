// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { owns, returnRefusals, type OpenIntent, type OpenRequest, type DocumentOpenContext } from '../engine/rv-document-open';
import { LoadAbortedError } from '../engine/rv-scene-loader';
import { debug } from '../engine/rv-debug';
import { reportProblem } from './problems-store';
import { showInstruction } from './instruction-store';

const reported = new Set<number>();

/** Dashboard fallbacks cover only opens that did not already produce a Problem and toast.
 * A CONNECT boot restore counts as reported even when it produces only the Problem. */
export function hasReportedOpenFailure(intent: OpenIntent | DocumentOpenContext | OpenRequest): boolean {
  return reported.has('id' in intent ? intent.id : intent.openId);
}

/** Nested callers share the intent id, including contexts copied for a tracked load. */
export function reportOpenFailure(intent: OpenIntent | DocumentOpenContext | OpenRequest, failure: {
  kind: 'document' | 'project'; name: string; reason: unknown; problemOnly?: boolean;
}): void {
  if (failure.reason instanceof LoadAbortedError) { debug('loader', 'Open superseded', failure); return; }
  if ('current' in intent ? !intent.current() : !owns(intent)) { debug('loader', 'Open failure superseded', failure); return; }
  const id = 'id' in intent ? intent.id : intent.openId;
  if (failure.reason instanceof Error && returnRefusals.get(failure.reason) === id) return;
  if (reported.has(id)) return;
  reported.add(id);
  const code = failure.kind === 'project' ? 'project-open-failed' : 'open-failed';
  const title = `${failure.kind === 'project' ? 'Project ' : ''}"${failure.name}" could not be opened`;
  const detail = failure.reason instanceof Error ? failure.reason.message : String(failure.reason);
  reportProblem({ id: `${code}:${id}`, severity: 'error', code, title, detail });
  if (failure.problemOnly) return;
  showInstruction({
    id: `${code}:${id}`, text: `${title}: ${detail}`, source: 'open-failure',
    anchor: { kind: 'edge', edge: 'bottom' }, style: 'toast', autoClearAfterMs: 8_000,
  });
}
