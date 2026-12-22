// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { SCENE_SETTINGS_START_FIELDS } from './rv-scene-settings-fields';

export interface StartLayoutSource {
  source: 'sceneSettings' | 'legacy' | 'none';
  raw: Record<string, unknown> | undefined;
}
const block = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/** Whole-block precedence, shared by runtime, capture and inspector; never merge sources.
 * Callers supply the main document root, never a placement or a traversed child.
 * This data-only module must not import the lazy start-layout body or its parser.
 */
export function resolveStartLayout(root: Pick<Object3D, 'userData'> | null | undefined): StartLayoutSource {
  return resolveStartLayoutComponents(root?.userData.realvirtual ?? {});
}

export function resolveStartLayoutComponents(components: Record<string, unknown>): StartLayoutSource {
  const settings = components.SceneSettings;
  if (block(settings) && Object.hasOwn(settings, 'StartEnabled')) {
    return { source: 'sceneSettings', raw: Object.fromEntries(SCENE_SETTINGS_START_FIELDS
      .filter(field => Object.hasOwn(settings, field)).map(field => [field.slice(5), settings[field]])) };
  }
  const legacy = components.WebStartLayout;
  return block(legacy) ? { source: 'legacy', raw: legacy } : { source: 'none', raw: undefined };
}

export function sceneSettingsStartPatch(layout: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(SCENE_SETTINGS_START_FIELDS.filter(field => Object.hasOwn(layout, field.slice(5)))
    .map(field => [field, structuredClone(layout[field.slice(5)])]));
}
