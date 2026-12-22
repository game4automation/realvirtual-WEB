// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { RENDER_MODE_IDS } from '../rv-render-modes';
import { listOpenerKinds } from '../hmi/panel-registry';
import {
  getRawOdtDef, loadSchemaFromSpec, registerComponent, setComponentInstance,
  type OdtProperty, type RVComponent,
} from './rv-component-registry';

export const WEB_START_LAYOUT_TYPE = 'WebStartLayout';

export interface StartPanel {
  Kind: string;
  Target: { type: 'ComponentReference'; address: string; componentType: string; componentIndex?: number } | null;
  Open: boolean;
  X: number; Y: number; W: number; H: number;
  Collapsed: boolean;
}
export interface WebStartLayoutConfig {
  Enabled: boolean;
  Mode: 'keep' | 'hmi' | 'commissioning' | 'des' | 'planner';
  SimState: 'keep' | 'play' | 'pause';
  SpeedFactor: number;
  UseCamera: boolean;
  CameraPosition: { x: number; y: number; z: number };
  CameraTarget: { x: number; y: number; z: number };
  CameraProjection: 'keep' | 'perspective' | 'orthographic';
  CameraFov: number;
  CameraOrthoHeight: number;
  GroupIsolation: string;
  AutoFilters: { ComponentType: string; Hidden: boolean }[];
  Panels: StartPanel[];
  Overlays: { Category: import('../overlay-visibility-store').OverlayCategory; Visible: boolean }[];
  Groups: { Group: string; Visible: boolean }[];
  RenderMode: 'keep' | import('../rv-render-modes').RenderMode;
}
export interface StartLayoutIssue {
  severity: 'warning' | 'error';
  field: string;
  message: string;
}
export interface StartLayoutParseResult {
  config: WebStartLayoutConfig;
  issues: StartLayoutIssue[];
  valid: boolean;
}

type Rule = OdtProperty;
const properties = getRawOdtDef(WEB_START_LAYOUT_TYPE)!.properties!;
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Parse without coercion or mutation. Enum warnings use schema defaults; errors block use.
 * Pass the currently registered opener kinds to classify panels, including lazy/private kinds.
 */
export function parseWebStartLayout(raw: unknown, knownPanelKinds: Iterable<string> = listOpenerKinds()): StartLayoutParseResult {
  const issues: StartLayoutIssue[] = [];
  const known = new Set(knownPanelKinds);
  const report = (field: string, message: string, severity: StartLayoutIssue['severity'] = 'error'): void => {
    issues.push({ field, message: `${field}: ${message}`, severity });
  };
  const read = (value: unknown, rule: Rule, field: string): unknown => {
    if (value === undefined) return structuredClone(rule.default);
    if (rule.$ref === '#/$defs/ComponentReference') {
      if (value !== null && (!isObject(value) || value.type !== 'ComponentReference'
        || typeof value.address !== 'string' || !/^(?:[^/#]+\/)*[^/#]*#[^/#]+$/.test(value.address)
        || typeof value.componentType !== 'string' || 'path' in value)) {
        report(field, 'Expected a ComponentReference object with a NodeId address, or null.');
      }
      return value;
    }
    if (rule.$ref === '#/$defs/Vector3') {
      if (!isObject(value) || !['x', 'y', 'z'].every(axis => typeof value[axis] === 'number' && Number.isFinite(value[axis]))) {
        report(field, 'Expected three finite coordinates in mm.');
      }
      return value;
    }
    if (rule.enum) {
      const allowed = field === 'RenderMode' ? ['keep', ...RENDER_MODE_IDS] : rule.enum;
      if (!allowed.includes(value as string)) {
        report(field, `Unknown enum value; using default "${String(rule.default)}".`, 'warning');
        return rule.default;
      }
    } else if (rule.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) report(field, 'Expected a finite number.');
      else if ((rule.minimum !== undefined && value < rule.minimum)
        || (rule.maximum !== undefined && value > rule.maximum)
        || (rule.anyOf && !rule.anyOf.some(range => range.const !== undefined ? value === range.const
          : (range.minimum === undefined || value >= range.minimum) && (range.maximum === undefined || value <= range.maximum)))) {
        report(field, 'Number is outside the allowed schema range.');
      }
    } else if (rule.type === 'array') {
      if (!Array.isArray(value)) report(field, 'Expected a list.');
      else return value.map((item, index) => readObject(item, rule.items!.properties!, `${field}[${index}].`));
    } else if (typeof value !== rule.type) report(field, `Expected ${String(rule.type)}.`);
    return value;
  };
  const readObject = (value: unknown, fields: Record<string, OdtProperty>, prefix: string): Record<string, unknown> => {
    if (!isObject(value)) report(prefix || WEB_START_LAYOUT_TYPE, 'Expected an object.');
    const source = isObject(value) ? value : {};
    return Object.fromEntries(Object.entries(fields).map(([key, rule]) => [key, read(source[key], rule, prefix + key)]));
  };
  const config = readObject(raw, properties, '') as unknown as WebStartLayoutConfig;
  if (Array.isArray(config.Panels)) config.Panels.forEach((panel, index) => {
    if (!known.has(panel.Kind)) report(`Panels[${index}].Kind`, `Unknown panel kind "${panel.Kind}".`, 'warning');
  });
  return { config, issues, valid: !issues.some(issue => issue.severity === 'error') };
}

/** Data only: authored camera values remain in Unity mm; no Apply/Capture side effects. */
export class RVWebStartLayout implements RVComponent, WebStartLayoutConfig {
  static readonly schema = loadSchemaFromSpec(WEB_START_LAYOUT_TYPE);
  isOwner = true;
  declare Enabled: WebStartLayoutConfig['Enabled'];
  declare Mode: WebStartLayoutConfig['Mode'];
  declare SimState: WebStartLayoutConfig['SimState'];
  declare SpeedFactor: number;
  declare UseCamera: boolean;
  declare CameraPosition: WebStartLayoutConfig['CameraPosition'];
  declare CameraTarget: WebStartLayoutConfig['CameraTarget'];
  declare CameraProjection: WebStartLayoutConfig['CameraProjection'];
  declare CameraFov: number;
  declare CameraOrthoHeight: number;
  declare GroupIsolation: string;
  declare AutoFilters: WebStartLayoutConfig['AutoFilters'];
  declare Panels: StartPanel[];
  declare Overlays: WebStartLayoutConfig['Overlays'];
  declare Groups: WebStartLayoutConfig['Groups'];
  declare RenderMode: WebStartLayoutConfig['RenderMode'];
  validation: StartLayoutParseResult;

  constructor(readonly node: Object3D) {
    this.validation = parseWebStartLayout({});
    Object.assign(this, this.validation.config);
  }

  init(): void { this.reapplyConfig(); }

  reapplyConfig(): void {
    // Read authored extras before applySchema's enum/numeric coercion can hide errors.
    const extras = this.node.userData.realvirtual?.[WEB_START_LAYOUT_TYPE];
    this.validation = parseWebStartLayout(extras ?? this);
    if (this.validation.valid) Object.assign(this, this.validation.config);
    for (const issue of this.validation.issues) {
      if (issue.severity === 'error') console.error(`[WebStartLayout] ${issue.message}`);
      else console.warn(`[WebStartLayout] ${issue.message}`);
    }
  }
}

registerComponent({
  type: WEB_START_LAYOUT_TYPE,
  displayName: 'Web Start Layout',
  schema: RVWebStartLayout.schema,
  capabilities: { authorable: true, ui: { badge: '#5c6bc0' } },
  create: node => new RVWebStartLayout(node),
  afterCreate: (instance, node) => setComponentInstance(node, instance),
});
