// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { RvOp } from '../../ops/rv-unified-ops';
import { SCENE_SETTING_OP_FIELDS, sceneSettingsBeforeOps, rootComponentsBeforeOps, type SceneEditsSettings } from './rv-scene-edits';
import { SCENE_SETTINGS_PATCH_FIELDS } from '../../engine/rv-scene-settings-fields';

/** Recover the settings basis for undo, preserving raw collision predecessors. */
export function sceneSettingsPredecessor(
  current: SceneEditsSettings,
  settings: Partial<SceneEditsSettings> | null,
  root: Object3D,
  ops: ReadonlyArray<RvOp>,
): SceneEditsSettings {
  // plan-2330 (review B1, node-identity 12): an op-driven setting keeps the value the
  // op log is folded onto. Untouched by the log → exactly the loaded bytes (absent =
  // no opinion, so a value of a previously open document never leaks into this one's
  // next save). Touched → the value BEFORE the log: these bytes may already contain
  // the log's result (the editor handback re-projects from its export), and adopting
  // that as the base would let a later undo be saved as the value it took back.
  const before = sceneSettingsBeforeOps(ops);
  const next: SceneEditsSettings = { ...current };
  if (settings?.catalogUrls !== undefined) next.catalogUrls = [...settings.catalogUrls];
  else delete next.catalogUrls;
  for (const field of SCENE_SETTING_OP_FIELDS) {
    if (field === 'collisionPairs' || field === 'collisionStartToleranceMm' || field === 'collisionStartToleranceDeg') {
      const base = field in before ? before[field] : root.userData?.realvirtual?.SceneSettings?.[field];
      if (base !== null && base !== undefined) Object.assign(next, { [field]: base });
      else delete next[field];
      continue;
    }
    // Preserve the legacy save default (500) for untouched old files only (plan-2523
    // Phase 2b, pinned by planner-grid-size-characterization).
    if (field === 'gridSizeMm' && !(field in before) && settings?.gridSizeMm === undefined) continue;
    const base = field in before ? before[field] : settings?.[field];
    if (field === 'physicsEnabled' ? typeof base === 'boolean'
      : typeof base === 'number') Object.assign(next, { [field]: base });
    else delete next[field];
  }
  // Root-field edits use their own op vocabulary. Reconstruct the first prev,
  // and clear untouched absent fields so a prior document/handback cannot leak
  // its snapshot into a later save (especially after undo removed the whole log).
  const rootBefore = rootComponentsBeforeOps(ops).SceneSettings ?? {};
  const stored = root.userData?.realvirtual?.SceneSettings ?? {};
  for (const field of SCENE_SETTINGS_PATCH_FIELDS) {
    const base = Object.hasOwn(rootBefore, field) ? rootBefore[field]
      : Object.hasOwn(stored, field) ? stored[field] : undefined;
    if (base === undefined) delete next[field];
    else Object.assign(next, { [field]: structuredClone(base) });
  }
  return next;
}
