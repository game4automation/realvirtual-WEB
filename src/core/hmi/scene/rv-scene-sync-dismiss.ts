// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { installSceneDismissal, type SceneSyncNotice } from './rv-scene-live-sync';

function signatureOf(n: SceneSyncNotice): string {
  switch (n.kind) {
    case 'conflict':
    case 'moved': return JSON.stringify([n.subject]);
    case 'autosave-error': return JSON.stringify([n.draftScope, n.slot, n.reason]);
    case 'stale-draft': return JSON.stringify([n.draftScope, n.documentId, n.variant, n.draftStamp]);
    case 'draft-restored': return JSON.stringify([n.draftScope, n.documentId, n.draftStamp]);
    case 'foreign-editor-draft': return JSON.stringify([n.projectId, n.rootDocumentId, n.draftStamp]);
    case 'other-tab': return JSON.stringify([n.slot, n.peer]);
    case 'orphaned-bindings': return JSON.stringify([n.modelId, n.count, [...n.paths].sort(), n.repairable]);
  }
}

const { latest, dismissed, sendClear } = installSceneDismissal(signatureOf);

/** A click belongs to the rendered notice, even if a newer report won the race. */
export function dismissSceneSyncNotice(id: string, shown?: SceneSyncNotice): void {
  const active = latest.get(id);
  if (!active) return;
  const signature = signatureOf(shown ?? active);
  if (dismissed.get(id) === signature) return;
  dismissed.set(id, signature);
  if (!shown || shown === active || signatureOf(active) === signature) sendClear(id);
}
