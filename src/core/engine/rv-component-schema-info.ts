// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-component-schema-info — what an author (human or agent) needs to know
 * about a component type, assembled from the two places that already hold it
 * (plan-517):
 *
 *  - FIELDS come from `schema/v1/rv-odt.json` (normative, already bundled) via
 *    {@link getRawOdtDef} - its structure half. The DESCRIPTION strings (~129 kB) are NOT in the
 *    startup bundle: they live in `rv-odt.descriptions.json` and load on demand through
 *    {@link ensureDescriptions}; until that promise resolved, descriptions read as ''. Every path
 *    that shows descriptions (MCP `web_component_schema`) awaits it first; types without a `$def` (inline schemas such as
 *    NodeKnowledge, library behaviours) are enumerated from their registered
 *    runtime schema instead.
 *  - RULES come from the `**Authoring rules:**` / `**Reference implementation
 *    notes (informative):**` blocks in `schema/v1/specification.md`, parsed by
 *    {@link parseSpecRules}. The spec text is ~180 kB and is NOT imported here —
 *    the caller loads it lazily and passes it in, so this module stays cheap
 *    enough for the inspector to import {@link isDriveExtension} from it.
 *
 * Synchronous queries over the registry and optional component feature declarations;
 * listing a pending type never imports its feature body.
 */

import {
  getCapabilities,
  getStructItemFields,
  loadSchemaFromSpec,
  getDisplayName,
  getOdtIndexGroup,
  getRawOdtDef,
  getRegisteredSchema,
  getTypesWithCapability,
  type FieldDescriptor,
  type OdtProperty,
} from './rv-component-registry';
import { canonicalFieldName, readStringConstraints, type StringConstraintFields } from './rv-string-constraints.mjs';
import { pendingAuthorableComponentTypes, type ComponentFeatureSource } from './rv-component-features';

// ─── Types ───────────────────────────────────────────────────────

import { normalizeRefTypes } from './rv-ref-types';
import type { Condition, Rule, Scalar } from './rv-field-rule-types';

/** One entry of the component-type list. */
export interface ComponentTypeSummary {
  type: string;
  displayName: string;
  category: string;
  description: string;
  /** True for drive behaviours: a `Drive` must exist on the SAME node. */
  requiresDriveOnSameNode: boolean;
  /** True = `editor.addComponent` accepts the type (activating its feature if needed). */
  authorable: boolean;
  /** Declared, inactive feature id; adding this type awaits its activation first. */
  feature?: string;
  /** Only when `authorable` is false: the tool or command that creates this type instead. */
  createVia?: string;
}

/** One field of a component type. */
export interface ComponentFieldInfo extends StringConstraintFields {
  itemFields?: ComponentFieldInfo[];
  name: string;
  type: string;
  default?: unknown;
  unit?: string;
  description: string;
  enum?: string[];
  readonly?: boolean;
  scope?: string;
  deprecated?: boolean;
  signal?: string;
  signalUnit?: string;
  unityCoords?: boolean;
  unityEuler?: FieldDescriptor['unityEuler'];
  sizeExtents?: FieldDescriptor['sizeExtents'];
  refType?: string | string[];
  group?: string;
  visibleWhen?: Condition;
  unsetValue?: Scalar;
  visibility?: 'code';
}

/** Full description of one component type. */
export interface ComponentSchemaInfo extends ComponentTypeSummary {
  fields: ComponentFieldInfo[];
  /** Machine-readable inspector rules; write commands do not enforce these yet. */
  fieldRules?: Rule[];
  visibility?: 'code';
  /** Normative authoring rules from the spec. */
  rules: string[];
  /** Informative notes about the reference implementation (realvirtual WEB). */
  notes: string[];
}

/** Rules and notes of one spec section. */
export interface SpecRuleBlock {
  rules: string[];
  notes: string[];
}

// ─── Gate shared with the inspector ─────────────────────────────

/**
 * Component types that only make sense next to a `Drive` on the SAME node —
 * drive behaviours (`Drive_*`) and drive add-ons. ONE function for the
 * inspector's "Add Component" gate and the `requiresDriveOnSameNode` flag of
 * `web_component_schema`, so the gate and what agents are told cannot drift.
 */
export function isDriveExtension(type: string): boolean {
  return type.startsWith('Drive_') || type === 'DrivePulseEncoder';
}

// ─── Special (non-authorable) types ─────────────────────────────

/**
 * Types that are part of every model but are NOT created with
 * `web_editor_add_component` (the command refuses them): the tool or command that creates
 * them instead. Listed with `authorable: false` so an agent never tries.
 */
export const NON_AUTHORABLE_CREATE_VIA: Readonly<Record<string, string>> = Object.freeze({
  RobotIK: 'ik.robot.rig',
  IKPath: 'ik.path.create',
  IKTarget: 'ik.target.add',
  Kinematic: 'editor.kinematize',
  // plan-650: a family needs parts, rules and a schema at once (provisionally not authorable).
  ParametricComponent: 'web_editor_parametric_define',
});

// ─── Lazy descriptions ───────────────────────────────────────────

/** path (`$defs/<Type>`, `$defs/<Type>/properties/<field>`) -> description; null until loaded. */
let descriptionMap: Readonly<Record<string, string>> | null = null;
const descriptionListeners = new Set<() => void>();
export function subscribeDescriptions(listener: () => void): () => void {
  descriptionListeners.add(listener);
  return () => { descriptionListeners.delete(listener); };
}
let descriptionLoad: Promise<void> | null = null;

/**
 * Loads the rv-odt description strings (separate chunk, generated by
 * `scripts/gen-odt-split.mjs`). Idempotent; a failed load may be retried by the next call.
 * Await it before `describeComponentType` / `listComponentTypes` when descriptions matter.
 */
export function ensureDescriptions(): Promise<void> {
  if (descriptionMap) return Promise.resolve();
  if (!descriptionLoad) {
    descriptionLoad = import('../../../schema/v1/rv-odt.descriptions.json').then(
      (m) => {
        descriptionMap = (m as unknown as { default: Record<string, string> }).default;
        descriptionListeners.forEach(listener => listener());
      },
      (err: unknown) => {
        descriptionLoad = null;
        throw err;
      },
    );
  }
  return descriptionLoad;
}

/** Description of one field ('' until {@link ensureDescriptions} resolved or when none exists). */
export function getFieldDescription(type: string, field: string): string {
  return fieldDescriptionOf(getRawOdtDef(type) || getRegisteredSchema(type)
    || descriptionMap?.[`$defs/${type}`] !== undefined
    || descriptionMap?.[`$defs/${type}/properties/${field}`] !== undefined ? type : type.replace(/_\d+$/, ''), field);
}

/** True once {@link ensureDescriptions} resolved. */
export function descriptionsLoaded(): boolean {
  return descriptionMap !== null;
}

// ─── List ────────────────────────────────────────────────────────

function descriptionOf(type: string): string {
  return descriptionMap?.[`$defs/${type}`] ?? '';
}

function fieldDescriptionOf(type: string, field: string): string {
  return descriptionMap?.[`$defs/${type}/properties/${field}`] ?? '';
}

function categoryOf(type: string): string {
  return getCapabilities(type).ui.filter ?? getOdtIndexGroup(type) ?? 'other';
}

function summaryOf(type: string, features?: ComponentFeatureSource): ComponentTypeSummary {
  const pendingAuthorable = pendingAuthorableComponentTypes(features).has(type);
  const feature = pendingAuthorable ? features?.pendingFeatureForComponentType?.(type) : null;
  const authorable = getCapabilities(type).authorable || pendingAuthorable;
  const createVia = authorable ? undefined : NON_AUTHORABLE_CREATE_VIA[type];
  return {
    type,
    displayName: getDisplayName(type),
    category: categoryOf(type),
    description: descriptionOf(type),
    requiresDriveOnSameNode: isDriveExtension(type),
    authorable,
    ...(feature ? { feature } : {}),
    ...(createVia ? { createVia } : {}),
  };
}

/**
 * Every authorable component type plus the explicitly supported special types
 * (Kinematic), sorted by type name. Declared pending types are included without
 * loading their code; pass the viewer's features to include its declarations.
 */
export function listComponentTypes(features?: ComponentFeatureSource): ComponentTypeSummary[] {
  const types = new Set(getTypesWithCapability('authorable'));
  for (const type of pendingAuthorableComponentTypes(features)) types.add(type);
  for (const special of Object.keys(NON_AUTHORABLE_CREATE_VIA)) types.add(special);
  return [...types].sort((a, b) => a.localeCompare(b)).map((type) => summaryOf(type, features));
}

// ─── Detail ──────────────────────────────────────────────────────

const COMPONENT_REF = '#/$defs/ComponentReference';

function odtTypeName(p: OdtProperty): string {
  if (Array.isArray(p.type)) return p.type.join(' or ');
  if (p.$ref === COMPONENT_REF) return 'ComponentReference';
  if (p.$ref) return p.$ref.replace('#/$defs/', '');
  if (p.type === 'array') {
    if (p.items?.$ref === COMPONENT_REF) return 'ComponentReference[]';
    if (p.items?.$ref) return `${p.items.$ref.replace('#/$defs/', '')}[]`;
    if (p.items?.type) return `${p.items.type}[]`;
    return 'array';
  }
  if (Array.isArray(p.enum)) return 'enum';
  return p.type ?? 'unknown';
}

function fieldFromOdt(type: string, name: string, p: OdtProperty, descriptionPath = name): ComponentFieldInfo {
  const f: ComponentFieldInfo = { name, type: odtTypeName(p), description: fieldDescriptionOf(type, descriptionPath) };
  if (p.default !== undefined) f.default = p.default;
  if (typeof p.unit === 'string' && p.unit) f.unit = p.unit;
  // The RAW `enum` (canonical wire values), never `enumMap` — that one also
  // carries legacy aliases such as "0".
  if (Array.isArray(p.enum)) f.enum = [...p.enum];
  if (p.readonly === true) f.readonly = true;
  if (typeof p.scope === 'string') f.scope = p.scope;
  if (p.deprecated !== undefined && p.deprecated !== false) f.deprecated = true;
  if (typeof p.signal === 'string') f.signal = p.signal;
  if (typeof p.signalUnit === 'string') f.signalUnit = p.signalUnit;
  if (p.unityCoords === true) f.unityCoords = true;
  if (p.unityEuler === 'deg') f.unityEuler = p.unityEuler;
  if (p.sizeExtents === 'length-width-height') f.sizeExtents = p.sizeExtents;
  if (normalizeRefTypes(p.refType ?? p.items?.refType).length) f.refType = p.refType ?? p.items?.refType;
  return f;
}

const INLINE_TYPE_NAMES: Readonly<Record<FieldDescriptor['type'], string>> = {
  number: 'number',
  boolean: 'boolean',
  string: 'string',
  vector2: 'Vector2',
  vector3: 'Vector3',
  componentRef: 'ComponentReference',
  componentRefArray: 'ComponentReference[]',
  enum: 'enum',
  json: 'json',
};

function fieldFromInline(name: string, d: FieldDescriptor): ComponentFieldInfo {
  const f: ComponentFieldInfo = { name, type: INLINE_TYPE_NAMES[d.type] ?? d.type, description: '' };
  if (d.default !== undefined) f.default = d.default;
  if (d.unit) f.unit = d.unit;
  if (d.type === 'enum' && d.enumMap) f.enum = Object.keys(d.enumMap);
  if (d.readonly === true) f.readonly = true;
  if (d.scope) f.scope = d.scope;
  if (d.deprecated === true) f.deprecated = true;
  if (d.signal) f.signal = d.signal;
  if (d.signalUnit) f.signalUnit = d.signalUnit;
  if (d.unityCoords === true) f.unityCoords = true;
  if (d.unityEuler) f.unityEuler = d.unityEuler;
  if (d.sizeExtents) f.sizeExtents = d.sizeExtents;
  if (d.type === 'string') Object.assign(f, readStringConstraints(d));
  return f;
}

/** Resolve a stored or requested alias using the raw schema definition. */
export function canonicalFieldNameOf(type: string, field: string): string {
  return canonicalFieldName(getRawOdtDef(type.replace(/_\d+$/, '')), field);
}

/** True when `describeComponentType` can describe the type. */
export function isDescribableType(type: string, features?: ComponentFeatureSource): boolean {
  return !!getRawOdtDef(type) || !!getRegisteredSchema(type) || type in NON_AUTHORABLE_CREATE_VIA
    || pendingAuthorableComponentTypes(features).has(type)
    // A known non-authorable trigger (e.g. legacy DES Station) can still be
    // described as authorable:false without listing it or advertising activation.
    || features?.pendingFeatureForComponentType?.(type) != null;
}

/**
 * Full description of one type: fields (rv-odt `$def`, else the registered
 * inline schema — every field, including those without a default and
 * `scope:'none'` ones) plus the spec's rules and notes. `specText` is the
 * lazily loaded specification.md; `null` → no rules/notes. Descriptions are empty until
 * {@link ensureDescriptions} resolved. Returns null for a
 * type that is neither spec'd, registered nor declared by a pending feature.
 */
export function describeComponentType(type: string, specText: string | null, features?: ComponentFeatureSource): ComponentSchemaInfo | null {
  if (!isDescribableType(type, features)) return null;
  const def = getRawOdtDef(type);
  let fields: ComponentFieldInfo[];
  if (def) {
    // Helper definitions (ComponentReference, ...) are not mapper-supported and carry no string constraints.
    let schema: ReturnType<typeof loadSchemaFromSpec> = {};
    try { schema = loadSchemaFromSpec(type); } catch { /* described from the raw property only */ }
    fields = Object.entries(def.properties ?? {}).map(([name, p]) => {
      const f = fieldFromOdt(type, name, p);
      if (schema[name]?.type === 'string') Object.assign(f, readStringConstraints(schema[name]));
      try {
        const items = getStructItemFields(type, name);
        if (items) f.itemFields = Object.entries(items).map(([itemName, d]) => {
          const item = fieldFromInline(itemName, d);
          item.description = fieldDescriptionOf(type, `${name}/items/properties/${itemName}`);
          return item;
        });
      } catch {
        f.itemFields = Object.entries(p.items?.properties ?? {}).map(([itemName, raw]) => ({
          ...fieldFromOdt(type, itemName, raw, `${name}/items/properties/${itemName}`),
          ...readStringConstraints(raw),
        }));
      }
      return f;
    });
  } else {
    fields = Object.entries(getRegisteredSchema(type) ?? {}).map(([name, d]) => fieldFromInline(name, d));
  }
  const block = specText ? parseSpecRules(specText).get(type) : undefined;
  return {
    ...summaryOf(type, features),
    fields,
    rules: block ? [...block.rules] : [],
    notes: block ? [...block.notes] : [],
  };
}

// ─── Spec rule parser ────────────────────────────────────────────

/** Marker line of the normative block. */
export const RULES_MARKER = '**Authoring rules:**';
/** Marker line of the informative block. */
export const NOTES_MARKER = '**Reference implementation notes (informative):**';

// The subnumber may carry a letter suffix (`7a.11b`), which the spec uses to
// insert a type between two already-numbered ones without renumbering the rest.
// Without the `[a-z]?` such a section was dropped whole: its authoring rules
// never reached `web_component_schema` and no warning said so (plan-2047).
// The same grammar is asserted from the test side in
// tests/component-schema-rules-sync.test.ts — keep both in step.
const HEADING_RE = /^#### 7[a-g]\.\d+[a-z]? (\S+)\s*$/;

let _cache: { text: string; map: Map<string, SpecRuleBlock> } | null = null;

/**
 * Parse every Section-7 subsection (`#### 7x.N <Type>`) for its rule and note
 * blocks. A block is its marker line followed by `- ` bullets; an indented line
 * continues the previous bullet; any other line ends the block. Types without
 * blocks are absent from the map. Cached per text.
 */
export function parseSpecRules(specText: string): Map<string, SpecRuleBlock> {
  if (_cache && _cache.text === specText) return _cache.map;
  const map = new Map<string, SpecRuleBlock>();
  let type: string | null = null;
  let target: string[] | null = null;
  for (const raw of specText.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line.startsWith('#')) {
      const m = HEADING_RE.exec(line);
      type = m ? m[1] : null;
      target = null;
      continue;
    }
    if (!type) continue;
    const t = line.trim();
    if (t === RULES_MARKER || t === NOTES_MARKER) {
      let block = map.get(type);
      if (!block) map.set(type, (block = { rules: [], notes: [] }));
      target = t === RULES_MARKER ? block.rules : block.notes;
      continue;
    }
    if (!target) continue;
    if (line.startsWith('- ')) {
      target.push(line.slice(2).trim());
    } else if (/^\s+\S/.test(line) && target.length > 0) {
      target[target.length - 1] += ` ${t}`;
    } else {
      target = null;
    }
  }
  _cache = { text: specText, map };
  return map;
}
