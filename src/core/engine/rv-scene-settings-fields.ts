// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { WebStartLayoutConfig } from './rv-web-start-layout';

/** Authoring vocabulary only; this module must not activate the start-layout feature. */
export const RECEIVER_MODES = ['viewer', 'hmi', 'commissioning', 'des', 'planner'] as const;
export const SCENE_SETTINGS_START_FIELDS = [
  'StartEnabled', 'StartMode', 'StartSimState', 'StartSpeedFactor', 'StartUseCamera',
  'StartCameraPosition', 'StartCameraTarget', 'StartCameraProjection', 'StartCameraFov',
  'StartCameraOrthoHeight', 'StartGroupIsolation', 'StartAutoFilters', 'StartPanels',
  'StartOverlays', 'StartGroups', 'StartRenderMode',
] as const;
/** Receiver options (plan-2563 F3/F10/F11); like ShareLockMode they apply only to a receiver. */
export const SCENE_SETTINGS_SHARE_FIELDS = ['ShareLockMode', 'ShareEditLocked', 'ShareExportLocked'] as const;
export const SCENE_SETTINGS_SCENE_FIELDS = ['SuppressGround'] as const;
export const PRESENTATION_FIELDS = ['ViewerUi', 'StartSound'] as const;
export const isPresentationField = (field: string): boolean => (PRESENTATION_FIELDS as readonly string[]).includes(field);
export const SCENE_SETTINGS_PATCH_FIELDS = [
  ...PRESENTATION_FIELDS,
  ...SCENE_SETTINGS_START_FIELDS, ...SCENE_SETTINGS_SHARE_FIELDS, ...SCENE_SETTINGS_SCENE_FIELDS,
] as const;
export type SceneSettingsPatchField = typeof SCENE_SETTINGS_PATCH_FIELDS[number];
export type SceneSettingsStartSharing = {
  [K in keyof WebStartLayoutConfig as `Start${K}`]?: WebStartLayoutConfig[K]
} & {
  ShareLockMode?: 'none' | typeof RECEIVER_MODES[number];
  ShareEditLocked?: boolean;
  ShareExportLocked?: boolean;
  SuppressGround?: boolean;
  ViewerUi?: 'Always' | 'DesktopOnly' | 'Never';
  StartSound?: 'Muted' | 'On';
};

/** Match readHint in rv-scene-loader, including precedence of the dotted key. */
export function legacySuppressGroundHint(rootUserData: Record<string, unknown> | undefined): boolean {
  if (!rootUserData) return false;
  if ('realvirtual.SuppressGround' in rootUserData) return rootUserData['realvirtual.SuppressGround'] === true;
  const realvirtual = rootUserData.realvirtual;
  return realvirtual !== null && typeof realvirtual === 'object'
    && (realvirtual as Record<string, unknown>).SuppressGround === true;
}

/** An explicit false also overrides a legacy model that hides the floor. */
export function resolveSuppressGround(sceneSettings: Record<string, unknown> | undefined, hint: boolean): boolean {
  const value = sceneSettings?.SuppressGround;
  return typeof value === 'boolean' ? value : hint;
}

export function isSceneSettingsPatchField(field: string): field is SceneSettingsPatchField {
  return (SCENE_SETTINGS_PATCH_FIELDS as readonly string[]).includes(field);
}

/** Persistence is lossless, including invalid authored values. Validation belongs to writes/use. */
export function copySceneSettingsPatchFields(source: Record<string, unknown>): SceneSettingsStartSharing {
  return Object.fromEntries(SCENE_SETTINGS_PATCH_FIELDS.filter(field => Object.hasOwn(source, field))
    .map(field => [field, structuredClone(source[field])]));
}

/** Main-document policy never carries into a placement or its parent's save. */
export function filterPlacementSceneSettings(rv: Record<string, unknown>): boolean {
  const value = rv.SceneSettings;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const fields = value as Record<string, unknown>;
  const keys = Object.keys(fields).filter(isSceneSettingsPatchField);
  if (!keys.length) return false;
  const next = { ...fields };
  for (const key of keys) delete next[key];
  if (Object.keys(next).length) rv.SceneSettings = next;
  else delete rv.SceneSettings;
  return true;
}
