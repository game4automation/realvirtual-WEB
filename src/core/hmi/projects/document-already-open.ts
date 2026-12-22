// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * document-already-open — the dashboard's "this card is already open" rule
 * (stability test 2026-12-09, B1).
 *
 * Opening the document that is already on screen only closes the dashboard.
 * Until this rule the card compared the cross-mode handle's document id alone.
 * After a project switch the handle still named the previous project's
 * document, so a card of the arriving project carrying the same id — or the
 * same card after returning to the old project — was taken for "already open":
 * the dashboard closed and the user was left on the empty scene the switch had
 * unloaded to.
 *
 * Thomas, 2026-12-09: the comparison always includes the project. A document
 * is "already open" only when ALL of these hold:
 *
 *  - the handle (`getOpenDocumentBase()`, what is on screen) names it;
 *  - the scene store's own document identity names it — the handle alone can
 *    be stale, and the asset editor may show a different document;
 *  - the scene store's document belongs to the project the card is in.
 *
 * Any doubt answers "not open", which merely reloads — the conservative side
 * of plan-711 risk 8. Kept out of `ProjectsDashboardHost.tsx` because that file
 * cannot be rendered by a test.
 */

import { documentBase, sameDocumentBase } from '../../editor/active-asset-store';
import type { AssetBase } from '../../editor/rv-asset-document';

/** What the rule reads from the scene store. */
export interface OpenDocumentFacts {
  documentIdentity(): AssetBase | null;
  documentProjectId(): string | null;
}

export function isDocumentAlreadyOpen(
  scene: OpenDocumentFacts | null | undefined,
  onScreen: AssetBase | null,
  projectId: string | null | undefined,
  documentId: string,
): boolean {
  if (!scene || !projectId || !documentId) return false;
  const wanted = documentBase(documentId, '', '', projectId);
  return sameDocumentBase(onScreen, wanted)
    && sameDocumentBase(scene.documentIdentity(), wanted)
    && scene.documentProjectId() === projectId;
}
