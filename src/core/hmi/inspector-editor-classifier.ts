// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { normalizeRefTypes } from '../engine/rv-ref-types';
import type { ComponentSchema, FieldDescriptor } from '../engine/rv-component-registry';

/** Evidence supplied AFTER schema and renderer discovery. No global registry or tier knowledge. */
export interface InspectorEditorComponent {
  componentType: string;
  schema: Readonly<ComponentSchema>;
  fields: Readonly<Record<string, InspectorEditorEvidence>>;
  /** Consumed fields that have no declared schema; never invent their semantics. */
  rawFields?: Readonly<Record<string, { location: string; renderer?: string }>>;
  excludedFields?: Readonly<Record<string, { reason: string; location: string }>>;
  registeredFields?: readonly string[];
  consumedFields?: readonly string[];
}

/** Custom-wrapper proof comes from registration metadata, never renderer source text. */
export type InspectorEditorRegistration =
  | { kind: 'custom'; location: string }
  | { kind: 'standard-editor'; editor: string; location: string }
  | { kind: 'standard-struct'; location: string }
  | { kind: 'standard-slot'; signal: string; location: string }
  | { kind: 'standard-picker'; target: InspectorReferenceTarget; array: boolean; location: string };

export type InspectorReferenceTarget =
  | { kind: 'node' }
  | { kind: 'component'; componentType: string | string[] }
  | { kind: 'signal'; signalTypes: readonly string[] };

export interface InspectorEditorEvidence {
  /** Actual route, plus its result without an authored value. */
  editor: string;
  absentEditor: string;
  nullEditor: string;
  structArray?: boolean;
  registration?: InspectorEditorRegistration;
  /** Generic section dispatch, guarded by inspector-editor-dispatch.test.tsx.
   * Only applies without a registered renderer; this is not wrapper metadata. */
  standardRoute?:
    | { kind: 'slot'; signal: string }
    | { kind: 'picker'; target: InspectorReferenceTarget; array: boolean };
  declaredTarget?: InspectorReferenceTarget;
  location?: string;
}

export interface InspectorEditorFinding {
  editor: string;
  rules: number[];
  kind: 'predicate' | 'review';
  reason: string;
  location?: string;
}

export type InspectorEditorInventory = Record<string, InspectorEditorFinding>;

export function declaredEditor(desc: FieldDescriptor): string {
  if (desc.type === 'string' && desc.format === 'hex-color') return 'hex-color';
  if (desc.type === 'string' && desc.format === 'multiline') return 'multiline-string';
  if (desc.signal) return 'signal-slot';
  if (desc.type === 'componentRef' || desc.type === 'componentRefArray') return 'reference-picker';
  if (desc.type === 'json') return desc.enumItems ? 'enum-list' : 'object';
  return desc.type;
}

function sameTarget(a: InspectorReferenceTarget, b: InspectorReferenceTarget | undefined): boolean {
  if (!b || a.kind !== b.kind) return false;
  if (a.kind === 'node') return true;
  if (a.kind === 'component') return b.kind === 'component' && JSON.stringify(normalizeRefTypes(a.componentType).sort()) === JSON.stringify(normalizeRefTypes(b.componentType).sort());
  return b.kind === 'signal' && JSON.stringify([...a.signalTypes].sort()) === JSON.stringify([...b.signalTypes].sort());
}

/**
 * Returns deviations only, keyed by type.field. Values are deliberately not an
 * input: the adapter probes the generic selector with absent/null/representative
 * values. The Browser dispatch guard proves generic section composition once.
 * Custom renderers require review for 2/7/9/10 unless registry metadata proves
 * the matching standard wrapper. Curated reviews cover rules 1/3/12.
 */
export function classifyInspectorEditors(
  components: Iterable<InspectorEditorComponent>,
): InspectorEditorInventory {
  const result: InspectorEditorInventory = {};
  for (const component of components) {
    for (const [field, desc] of Object.entries(component.schema)) {
      if (component.excludedFields?.[field]) continue;
      if (desc.deprecated || desc.scope === 'none') continue;
      const editable = !desc.readonly && desc.scope !== 'des';
      if (!editable && !desc.signal) continue;
      const key = `${component.componentType}.${field}`;
      const evidence = component.fields[field];
      if (!evidence) throw new Error(`Missing editor evidence for ${key}`);
      const rules: number[] = [];
      const reasons: string[] = [];
      const expected = declaredEditor(desc);
      const registration = evidence.registration;
      if (evidence.editor.startsWith('registered:') && !registration) throw new Error(`Missing renderer registration evidence for ${key}`);
      const custom = registration?.kind === 'custom';
      if (custom) {
        if (editable) rules.push(2);
        if (editable && evidence.structArray) rules.push(7);
        if (desc.signal) rules.push(9);
        if (editable && !desc.signal && ['componentRef', 'componentRefArray'].includes(desc.type)) rules.push(10);
        if (!evidence.location && !registration?.location) throw new Error(`Missing review location for ${key}`);
        if (rules.length) result[key] = { editor: evidence.editor, rules, kind: 'review',
          reason: 'custom renderer',
          location: registration?.location ?? evidence.location };
        continue;
      }
      const route = registration ? undefined : evidence.standardRoute;
      const slotRow = (registration?.kind === 'standard-slot' && registration.signal === desc.signal)
        || (route?.kind === 'slot' && route.signal === desc.signal);
      const target: InspectorReferenceTarget | undefined = evidence.declaredTarget
        ?? (desc.refSignalTypes?.length ? { kind: 'signal', signalTypes: desc.refSignalTypes }
          : desc.refTarget === 'node' ? { kind: 'node' }
            : desc.refType ? { kind: 'component', componentType: desc.refType } : undefined);
      const picker = registration?.kind === 'standard-picker' ? registration : route?.kind === 'picker' ? route : undefined;
      const referencePicker = ['componentRef', 'componentRefArray'].includes(desc.type) && !!picker
        && picker.array === (desc.type === 'componentRefArray') && sameTarget(picker.target, target);
      const structRenderer = registration?.kind === 'standard-struct' && evidence.structArray;
      const standardEditor = registration?.kind === 'standard-editor' && registration.editor === expected;
      if (editable && !slotRow && !referencePicker && !structRenderer && !standardEditor
        && [evidence.editor, evidence.absentEditor, evidence.nullEditor].some(editor => editor !== expected)) {
        rules.push(2);
        reasons.push(`Declared ${desc.type} routes to ${evidence.editor}; absent=${evidence.absentEditor}, null=${evidence.nullEditor} (expected ${expected}).`);
      }
      if (editable && evidence.structArray && !structRenderer) {
        rules.push(7);
        reasons.push('Array of structs has no registered standard struct renderer.');
      }
      if (desc.signal && !slotRow) {
        rules.push(9);
        reasons.push('Declared signal slot has no standard slot row.');
      }
      if (editable && (desc.type === 'componentRef' || desc.type === 'componentRefArray') && !desc.signal && !referencePicker) {
        rules.push(10);
        reasons.push('Editable reference has no standard picker for its declared target.');
      }
      if (rules.length) result[key] = {
        editor: evidence.editor, rules, kind: 'predicate', reason: reasons.join(' '),
        ...(evidence.location ? { location: evidence.location } : {}),
      };
    }
    for (const [field, raw] of Object.entries(component.rawFields ?? {})) {
      if (component.excludedFields?.[field]) continue;
      if (component.schema[field]) throw new Error(`Raw field duplicates schema: ${component.componentType}.${field}`);
      result[`${component.componentType}.${field}`] = { editor: raw.renderer ? `registered:${raw.renderer}` : 'undeclared',
        rules: [2], kind: 'review', reason: raw.renderer ? 'custom renderer' : 'Consumed raw field has no declared editor semantics.',
        location: raw.location };
    }
  }
  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

/** Exact membership: fixes must remove their stale exception as well. */
export function inspectorInventoryDrift(actual: InspectorEditorInventory, frozen: InspectorEditorInventory): string[] {
  const messages: string[] = [];
  // The line number of a location is evidence, not identity: an unrelated edit above it must not trip the guard.
  const signature = (finding: InspectorEditorFinding): string => JSON.stringify([
    finding.editor, [...finding.rules].sort((a, b) => a - b), finding.kind, finding.reason,
    finding.location?.replace(/:\d+$/, '') ?? null,
  ]);
  for (const [key, finding] of Object.entries(actual)) {
    if (!frozen[key]) messages.push(`New deviation: ${key} (rules ${finding.rules.join(', ')}).`);
    else if (signature(finding) !== signature(frozen[key]!)) messages.push(`Changed deviation: ${key}. Review inventory evidence.`);
  }
  for (const key of Object.keys(frozen)) {
    if (!actual[key]) messages.push(`Fixed deviation: ${key} — aus Inventar streichen.`);
  }
  return messages;
}
