// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The start target of the attested headless service tab (plan-2687 F2/E1, fix round 1 finding 5).
 *
 * The exception from plan-2394 E13 (no automatic CONNECT integration of a CONNECT-folder project)
 * holds only for the project and the document this tab was started with, never for whatever the URL
 * says later: `SceneStore.openDocument()` rewrites `?doc` when another document opens. The attestation
 * (`boot-viewer-service.ts`, a chunk only the service boot loads) therefore captures both once: the
 * project it recorded in `viewerService.project` and the `?doc` of the launch URL.
 *
 * Both are resolved against the open project's manifest identity (contract documents-projects
 * rule 2: a document is a manifest row with a stable id) and then frozen for the attested session.
 * Without `?doc` the target is the first document of that project opened in this tab.
 *
 * Fix round 2, finding 3: the report to `POST /project/active-document` that the seat gate held back
 * goes out when that gate actually opens - the seat became ours (explicit takeover or the implicit win
 * at the first `init_values`/`data` write), or the gateway turned out to have no seats - once per
 * session, document and seat generation.
 */

import { viewerService } from './usage-gate';
import { getProjectStore } from '../project/project-store';
import { getOpenDocumentBase } from '../editor/active-asset-store';
import { setServiceDocumentCheck, notifyActiveDocumentAfterSeat, _mayNotifyConnect } from './connect-state';
import { getConnectWriteSeat, subscribeConnectWriteSeat } from './connect-write-seat';

/** The seat gate of the service exception (as in `_mayNotifyConnect`): our seat, or seats explicitly absent. */
const seatOpen = (seat: ReturnType<typeof getConnectWriteSeat>): boolean => seat.supported ? seat.mine : seat.unsupported;

interface StartTarget { session: string; project: string; doc: string; projectId: string | null; documentId: string | null }

function startDocumentOpen(target: StartTarget): boolean {
  if (!viewerService.sessionId || viewerService.sessionId !== target.session) return false;
  const snapshot = getProjectStore().getSnapshot();
  const project = snapshot.project;
  if (!project) return false;
  if (target.projectId === null) {
    const wanted = target.project.toLowerCase();
    if (![project.id, project.canonicalName, project.name].some(v => typeof v === 'string' && v.toLowerCase() === wanted)) return false;
    target.projectId = project.id;
  }
  if (project.id !== target.projectId) return false;
  const base = getOpenDocumentBase();
  if (!base || base.kind !== 'document') return false;
  const open = snapshot.documents.find(d => d.id === base.documentId)
    ?? (base.path ? snapshot.documents.find(d => d.path === base.path) : undefined);
  if (!open?.id) return false;
  if (target.documentId === null) {
    const row = target.doc ? snapshot.documents.find(d => d.id === target.doc || d.path === target.doc) : open;
    if (!row?.id) return false;
    target.documentId = row.id;
  }
  return open.id === target.documentId;
}

/**
 * Captures the start target of the attested session once (called right after a successful attestation,
 * with the launch URL's `?doc`). A tab without an attested session and project never gets a target.
 */
export function installServiceStartTarget(doc: string | null): void {
  unsubscribeSeat?.();
  unsubscribeSeat = null;
  const session = viewerService.sessionId;
  const project = viewerService.project.trim();
  if (!session || !project) { setServiceDocumentCheck(null); return; }
  const target: StartTarget = { session, project, doc: (doc ?? '').trim(), projectId: null, documentId: null };
  setServiceDocumentCheck(() => startDocumentOpen(target));
  let open = seatOpen(getConnectWriteSeat());
  let reported: string | null = null;
  unsubscribeSeat = subscribeConnectWriteSeat(() => {
    const seat = getConnectWriteSeat();
    const was = open;
    open = seatOpen(seat);
    if (was || !open || viewerService.sessionId !== session) return;
    // The transition closed -> open, deduplicated by session, document and seat generation. Recorded only
    // when the notify was admitted, so a gate that opens before the start document is open loses nothing:
    // that document's own open event reports it then.
    startDocumentOpen(target); // resolves the frozen start document before it keys the report
    const key = `${session}|${target.documentId ?? ''}|${seat.generation}`;
    if (key === reported || !_mayNotifyConnect()) return;
    reported = key;
    notifyActiveDocumentAfterSeat();
  });
}

let unsubscribeSeat: (() => void) | null = null;
