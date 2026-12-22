// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../rv-viewer';
import { getSceneSettings } from '../engine/rv-asset-reference';
import { getSceneStore } from '../hmi/scene/scene-store-ref';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { ensureFeatureIfDeclared } from '../rv-feature-loader';
import { clearProblem, COLLISION_DERIVE_PROBLEMS, getProblem, reportProblem } from '../hmi/problems-store';

const FEATURE = 'collision-derive';
const pending = new WeakMap<RVViewer, { current(): boolean; release(): void }>();

function documentOf(viewer: RVViewer) {
  const asset = getActiveAssetContext();
  return viewer.modes?.activeMode === 'editor' && asset?.viewer === viewer
    ? asset.doc.document : getSceneStore()?.document;
}

/**
 * Prepare code only (plan-2522 R3 #2). The commercial plugin establishes policy
 * at load/reset; completing this request never installs a provider or rebuilds.
 * History's monotone generation also detects undo followed by redo to Automatic.
 */
export function requestCollisionDerivation(viewer: RVViewer, fromReset = false): void {
  const root = viewer.currentModelRoot;
  if (!root || getSceneSettings(root)?.collisionPairs !== 'Automatic') return;
  const features = viewer.features;
  if (!features?.isDeclared(FEATURE) || features.isActive(FEATURE)) return;
  const loading = COLLISION_DERIVE_PROBLEMS.loading;
  if (fromReset) reportProblem({ ...loading, id: loading.code,
    title: 'Automatic collision pairs are loading',
    detail: 'Automatic collision pairs are loading; takes effect at the next reset.',
  });
  const previous = pending.get(viewer);
  if (previous?.current()) return;
  previous?.release();

  const load = viewer.loadGeneration, document = documentOf(viewer), generation = document?.changeSeq;
  let cancelled = false;
  const current = (): boolean => !cancelled && viewer.loadGeneration === load
    && viewer.currentModelRoot === root && documentOf(viewer) === document
    && document?.changeSeq === generation && getSceneSettings(root)?.collisionPairs === 'Automatic';
  let offHistory: (() => void) | undefined, offClear: (() => void) | undefined;
  const release = (): void => { cancelled = true; offHistory?.(); offClear?.(); };
  const cancel = (): void => { clearProblem(loading.code); release(); };
  // Observing history only invalidates diagnostics. Undo/redo never asks for code.
  offHistory = document?.onHistoryChange(cancel);
  offClear = viewer.on?.('model-cleared', cancel);
  const request = { current, release };
  pending.set(viewer, request);
  void ensureFeatureIfDeclared(viewer, FEATURE, 'command:scene.setCollisionPairs', current).then(() => {
    if (current()) clearProblem(loading.code);
  }, error => {
    if (!current()) return;
    clearProblem(loading.code);
    const problem = COLLISION_DERIVE_PROBLEMS.unavailable;
    const id = `${problem.code}:${FEATURE}`;
    // Preserve the loader's Retry/Reload action when the declaration supplied
    // this code; also cover declarations that use the generic failure code.
    if (!getProblem(id)) reportProblem({ ...problem, id,
      title: 'Could not load automatic collision pairs',
      detail: `Loading the feature "${FEATURE}" failed: ${error instanceof Error ? error.message : String(error)}. The marked roles are used.`,
    });
  }).finally(() => {
    release();
    if (pending.get(viewer) === request) pending.delete(viewer);
  });
}
