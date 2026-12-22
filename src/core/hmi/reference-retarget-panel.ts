// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../rv-viewer';
import { inventoryRetargetReferences } from '../engine/rv-retarget-inventory';
import { getProblemsDocument } from './problems-store';
import { replaceRetargetProblems } from './reference-retarget-problems';

/** Called only by the open panel; a late import/scene settle cannot report into another document. */
export async function refreshRetargetProblems(viewer: RVViewer, documentKey: string, isCurrent: () => boolean): Promise<void> {
  await viewer.whenSceneReady?.();
  if (!isCurrent() || getProblemsDocument() !== documentKey || !viewer.registry) return;
  replaceRetargetProblems(documentKey, inventoryRetargetReferences(viewer.registry));
}
