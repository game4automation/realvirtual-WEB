// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-scene-glb-bake-settings — the default-scene `SceneSettings` block and the root
 * components (plan-2330, plan-2563), split out of rv-scene-glb-bake so that file stays
 * inside its size ratchet. It writes GLB JSON, so it lives in persistence/, not hmi/
 * (the embed graph must not gain an HMI module). Only {@link writeFileLevel} in rv-scene-glb-bake calls these.
 */

import { defaultSceneExtras, ensureDefaultSceneExtras } from './rv-glb-chunks';
import { isPlainObject } from '../hmi/scene/rv-scene-glb-bake-sockets';
import { UnrepresentableValueError, unrepresentableReason } from '../hmi/scene/rv-scene-settings-into-model';
import { SCENE_SETTINGS_PATCH_FIELDS, copySceneSettingsPatchFields } from '../engine/rv-scene-settings-fields';
import { writeRootComponentPatch, type MaterialisedEdits, type RootComponentPatch } from '../hmi/scene/rv-scene-edits';
import { RV_SCENE_SETTINGS_KEY, mergeSceneSettingsBlock, type SceneSettings, type StoredSceneSettings } from '../engine/rv-asset-reference';

// ─── Workspace settings ─────────────────────────────────────────────────

/**
 * Write (or clear) the `SceneSettings` block in the default scene extras.
 *
 * `undefined` means "no opinion" and leaves an authored block alone — the same
 * distinction {@link BakeOptions.clearCameraWhenUnset} draws for the camera, and
 * for the same reason: a bake that only folds a field change into a model must
 * not delete settings it was never told about.
 *
 * plan-2330 Phase 3a: `patch` is the op log's `setSceneSetting` fold
 * (`MaterialisedEdits.sceneSettings`) and wins over `settings` per touched field
 * (`null` removes the field). Fields outside the block writer's set
 * (unknown keys) survive verbatim.
 */
export function writeSceneSettings(
  json: Record<string, unknown>,
  settings: SceneSettings | null | undefined,
  patch: MaterialisedEdits['sceneSettings'],
): boolean {
  const touched = !!patch && Object.keys(patch).length > 0;
  if (settings === undefined && !touched) return false;
  if (settings === null) {
    const rv = defaultSceneExtras(json)?.realvirtual;
    if (isPlainObject(rv)) delete rv[RV_SCENE_SETTINGS_KEY];
    return false;
  }
  const sceneExtras = ensureDefaultSceneExtras(json);
  const rv = (sceneExtras.realvirtual ??= {}) as Record<string, unknown>;
  const existing = rv[RV_SCENE_SETTINGS_KEY];
  const stored = sceneSettingsOfBlock(existing);
  const effective: StoredSceneSettings = settings ? { ...settings } : stored;
  // Start/sharing are also root-component ops. A snapshot from an older reader
  // must not erase them; explicit absence is applied by writeRootComponents below.
  for (const field of SCENE_SETTINGS_PATCH_FIELDS) {
    if (!(field in effective) && Object.hasOwn(stored, field)) effective[field] = stored[field];
  }
  // A sanitized runtime snapshot may omit invalid stored collision values.
  // Only an explicit field reset is allowed to delete those values.
  for (const field of ['collisionPairs', 'collisionStartToleranceMm', 'collisionStartToleranceDeg'] as const) {
    const raw = stored[field];
    const invalid = field === 'collisionPairs' ? raw !== 'Marked' && raw !== 'Automatic' : typeof raw !== 'number';
    if (!(field in effective) && field in stored && invalid) effective[field] = raw;
  }
  if (patch && 'fixedTimeStepHz' in patch) {
    const v = patch.fixedTimeStepHz;
    if (typeof v === 'number') effective.fixedTimeStepHz = v;
    else delete effective.fixedTimeStepHz;
  }
  if (patch && 'physicsEnabled' in patch) {
    if (typeof patch.physicsEnabled === 'boolean') effective.physicsEnabled = patch.physicsEnabled;
    else delete effective.physicsEnabled;
  }
  if (patch && 'gridSizeMm' in patch) {
    if (typeof patch.gridSizeMm === 'number') effective.gridSizeMm = patch.gridSizeMm;
    else delete effective.gridSizeMm;
  }
  if (patch && 'collisionPairs' in patch) {
    if (patch.collisionPairs === null) delete effective.collisionPairs;
    else effective.collisionPairs = patch.collisionPairs;
  }
  for (const field of ['collisionStartToleranceMm', 'collisionStartToleranceDeg'] as const) {
    if (patch && field in patch) {
      if (patch[field] === null) delete effective[field];
      else effective[field] = patch[field];
    }
  }
  // Written as on main (plan-2523 pins it): a store snapshot always writes the block,
  // also when undo emptied it; start/sharing fields are absent then.
  rv[RV_SCENE_SETTINGS_KEY] = mergeSceneSettingsBlock(existing, effective);
  return true;
}

/** Root components share the loader's default-scene realvirtual extras block. */
export function writeRootComponents(json: Record<string, unknown>, basis: RootComponentPatch | undefined, patch: RootComponentPatch | undefined): void {
  if (!Object.keys(basis ?? {}).length && !Object.keys(patch ?? {}).length) return;
  for (const source of [basis, patch]) {
    for (const [component, fields] of Object.entries(source ?? {})) {
      for (const [field, value] of Object.entries(fields)) {
        const reason = value === undefined ? null : unrepresentableReason(value);
        if (reason) throw new UnrepresentableValueError([`${component}.${field}: ${reason}`]);
      }
    }
  }
  const extras = ensureDefaultSceneExtras(json);
  const rv = (extras.realvirtual ??= {}) as Record<string, unknown>;
  writeRootComponentPatch(rv, basis ?? {});
  writeRootComponentPatch(rv, patch ?? {});
}

/** The block-writer fields of a stored `SceneSettings` block, verbatim (plan-2330). */
function sceneSettingsOfBlock(block: unknown): StoredSceneSettings {
  const out: StoredSceneSettings = {};
  if (!isPlainObject(block)) return out;
  Object.assign(out, copySceneSettingsPatchFields(block));
  if (Array.isArray(block.catalogUrls)) out.catalogUrls = block.catalogUrls.filter((u): u is string => typeof u === 'string');
  if (typeof block.gridSizeMm === 'number') out.gridSizeMm = block.gridSizeMm;
  if (typeof block.fixedTimeStepHz === 'number') out.fixedTimeStepHz = block.fixedTimeStepHz;
  if (typeof block.physicsEnabled === 'boolean') out.physicsEnabled = block.physicsEnabled;
  for (const field of ['collisionPairs', 'collisionStartToleranceMm', 'collisionStartToleranceDeg'] as const) {
    if (Object.hasOwn(block, field)) out[field] = block[field];
  }
  return out;
}
