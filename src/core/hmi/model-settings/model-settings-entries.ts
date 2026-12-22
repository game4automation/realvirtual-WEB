// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getRegisteredSchema } from '../../engine/rv-component-registry';
import { isReleased } from '../../rv-release-gate';
import { PRESENTATION_FIELDS, SCENE_SETTINGS_PATCH_FIELDS, SCENE_SETTINGS_SCENE_FIELDS, SCENE_SETTINGS_SHARE_FIELDS } from '../../engine/rv-scene-settings-fields';
import { resolveStartLayoutComponents } from '../../engine/rv-start-layout-source';
import type { FieldWriteArgument } from '../rv-field-write-arguments';

type FieldSelection = readonly string[] | 'all';
export type ModelSettingsEntry =
  | { readonly kind: 'component'; readonly id: string; readonly type: string; readonly label: string;
      readonly fields: FieldSelection; readonly fieldLabels?: Readonly<Record<string, string>>;
      readonly readOnlyFields?: readonly string[]; readonly moreFields?: readonly string[];
      readonly writeArguments?: Readonly<Record<string, FieldWriteArgument>>;
      readonly releaseGate?: string;
      readonly owner?: 'controller'; readonly addable: boolean; readonly gated?: boolean; readonly order: number }
  | { readonly kind: 'link'; readonly id: 'operator-panels'; readonly label: string; readonly order: number }
  | { readonly kind: 'info'; readonly id: 'robot-home-pose'; readonly label: string; readonly text: string; readonly order: number };
export type ComponentSettingsEntry = Extract<ModelSettingsEntry, { kind: 'component' }>;

/** Core presentation data, not a plugin surface or another source of field semantics. */
export const MODEL_SETTINGS_ENTRIES: readonly ModelSettingsEntry[] = [
  { kind: 'component', id: 'simulation', type: 'SceneSettings', label: 'Simulation', order: 1, addable: false,
    fields: ['fixedTimeStepHz', 'physicsEnabled'],
    fieldLabels: { fixedTimeStepHz: 'Step rate', physicsEnabled: 'Physics' },
    writeArguments: { fixedTimeStepHz: 'hz', physicsEnabled: 'value' } },
  { kind: 'component', id: 'start', type: 'SceneSettings', label: 'Start', order: 2, addable: false,
    fields: ['StartEnabled', 'StartSimState', 'StartMode', 'StartSpeedFactor', 'StartUseCamera', 'StartCameraPosition', 'StartCameraTarget',
      'StartCameraProjection', 'StartCameraFov', 'StartCameraOrthoHeight', 'StartPanels'],
    fieldLabels: { StartSimState: 'Simulation at start', StartMode: 'Start workspace', StartSpeedFactor: 'Speed at start',
      StartUseCamera: 'Start view', StartPanels: 'Windows at start' },
    writeArguments: Object.fromEntries(SCENE_SETTINGS_PATCH_FIELDS.map(field => [field, { argument: 'fields', shape: 'field-map' as const }])),
    moreFields: ['StartOverlays', 'StartGroups', 'StartAutoFilters', 'StartRenderMode', 'StartGroupIsolation'] },
  { kind: 'component', id: 'sharing', type: 'SceneSettings', label: 'Sharing', order: 2.5, addable: false,
    fields: [...SCENE_SETTINGS_SHARE_FIELDS],
    fieldLabels: { ShareLockMode: 'Lock workspace', ShareEditLocked: 'Lock model', ShareExportLocked: 'Block saving and export' },
    releaseGate: 'share.modeLock',
    writeArguments: Object.fromEntries(SCENE_SETTINGS_SHARE_FIELDS.map(field => [field, { argument: 'fields', shape: 'field-map' as const }])) },
  { kind: 'component', id: 'scene', type: 'SceneSettings', label: 'Scene', order: 2.7, addable: false,
    fields: [...SCENE_SETTINGS_SCENE_FIELDS],
    fieldLabels: { SuppressGround: 'Hide floor' },
    releaseGate: 'sceneSettings.suppressGround',
    writeArguments: Object.fromEntries(SCENE_SETTINGS_SCENE_FIELDS.map(field => [field, { argument: 'fields', shape: 'field-map' as const }])) },
  { kind: 'component', id: 'controller', type: 'ConnectionMode', label: 'Controller', order: 3, addable: true,
    owner: 'controller', fields: ['StartMode', 'Takeover'], fieldLabels: { StartMode: 'Start mode' } },
  { kind: 'component', id: 'layout', type: 'SceneSettings', label: 'Layout', order: 4, addable: false,
    fields: ['gridSizeMm', 'catalogUrls'], readOnlyFields: ['catalogUrls'],
    writeArguments: { gridSizeMm: 'value' },
    fieldLabels: { gridSizeMm: 'Grid', catalogUrls: 'Library catalogues stored in this model (legacy)' } },
  { kind: 'component', id: 'showcase', type: 'Showcase', label: 'Showcase', order: 4.5,
    fields: 'all', addable: true, gated: true },
  { kind: 'link', id: 'operator-panels', label: 'Operator panels', order: 5 },
  { kind: 'component', id: 'environment', type: 'WebEnvironment', label: 'Environment', order: 6,
    fields: 'all', addable: true, gated: true },
  // 2522 owns these fields and their schema semantics.
  { kind: 'component', id: 'collision', type: 'SceneSettings', label: 'Collision', order: 7,
    fields: ['collisionPairs', 'collisionStartToleranceMm', 'collisionStartToleranceDeg'],
    fieldLabels: { collisionPairs: 'Collision pairs', collisionStartToleranceMm: 'Start tolerance',
      collisionStartToleranceDeg: 'Start tolerance (angle)' },
    writeArguments: { collisionPairs: 'value', collisionStartToleranceMm: 'mm', collisionStartToleranceDeg: 'deg' },
    addable: false, gated: true },
  { kind: 'info', id: 'robot-home-pose', label: 'Info', order: 8, text: 'Robots are saved in their home pose.' },
];

export function entryFields(entry: ComponentSettingsEntry): readonly string[] {
  const selection = entry.fields;
  if (selection === 'all') return Object.keys(getRegisteredSchema(entry.type) ?? {});
  return selection;
}

export function visibleModelSettingsEntries(): readonly ModelSettingsEntry[] {
  if (!isReleased('modelSettings.topNode')) return [];
  return MODEL_SETTINGS_ENTRIES.filter(entry => {
    if (entry.kind === 'component' && entry.releaseGate && !isReleased(entry.releaseGate)) return false;
    if (entry.kind !== 'component' || !entry.gated) return true;
    const schema = getRegisteredSchema(entry.type);
    if (!schema) return false;
    return entry.fields === 'all' ||
      (entry.fields.length > 0 && Object.prototype.hasOwnProperty.call(schema, entry.fields[0]));
  });
}

/** The root's ordinary component list must not offer another editor for these types. */
export function isGroupedModelSettingsType(type: string): boolean {
  const base = type.replace(/_\d+$/, '');
  if (base === 'WebStartLayout') return visibleModelSettingsEntries().some(entry => entry.id === 'start');
  return visibleModelSettingsEntries().some(entry => entry.kind === 'component' && entry.type === base);
}

const presentationLabels = { ViewerUi: 'Viewer interface', StartSound: 'Sound on open' };

/** A legacy layout still owns its layout fields. Presentation is always a root edit. */
export function legacyPresentationEntry(entry: ComponentSettingsEntry): ComponentSettingsEntry | undefined {
  if (entry.type !== 'WebStartLayout' || !isReleased('hmi.gameView')) return;
  return { kind: 'component', id: 'presentation', type: 'SceneSettings', label: 'Start', order: entry.order,
    fields: PRESENTATION_FIELDS, fieldLabels: presentationLabels, addable: false,
    writeArguments: Object.fromEntries(PRESENTATION_FIELDS.map(field => [field, { argument: 'fields', shape: 'field-map' as const }])) };
}

/** Whole-block source choice; absent StartEnabled keeps legacy authoring intact. */
export function startSettingsEntry(entry: ComponentSettingsEntry, components: Record<string, unknown>): ComponentSettingsEntry {
  if (entry.id !== 'start') return entry;
  if (resolveStartLayoutComponents(components).source !== 'legacy') {
    return isReleased('hmi.gameView') ? { ...entry, fields: [...PRESENTATION_FIELDS, ...entryFields(entry)],
      fieldLabels: { ...entry.fieldLabels, ...presentationLabels } } : entry;
  }
  const legacyName = (field: string) => field.replace(/^Start/, '');
  return { ...entry, type: 'WebStartLayout', addable: false, writeArguments: undefined,
    fields: entryFields(entry).map(legacyName), moreFields: entry.moreFields?.map(legacyName),
    fieldLabels: Object.fromEntries(Object.entries(entry.fieldLabels ?? {}).map(([field, label]) => [legacyName(field), label])) };
}
