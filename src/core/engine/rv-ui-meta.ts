// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getRawOdtDef, getRegisteredSchema, registerFieldRuleDependencies } from './rv-component-registry';
import { ruleDependencies } from './rv-field-rules';
import type { Condition as UiCondition, Rule as UiRule } from './rv-field-rule-types';

/** Informative inspector metadata, loaded separately from the normative structure. */
export interface FieldUiMeta {
  group?: string;
  advanced?: true;
  visibleWhen?: UiCondition;
  unsetValue?: string | number | boolean | null;
  [key: string]: unknown;
}
export interface TypeUiMeta { rules?: UiRule[] }
type RegisteredUiMeta = { fields?: Record<string, FieldUiMeta>; rules?: UiRule[] };
let uiMetaMap: Readonly<Record<string, FieldUiMeta & TypeUiMeta>> | null = null;
const registeredMeta = new Map<string, RegisteredUiMeta>();
export interface UiMetaDiagnostic { component: string; field: string; message: string }
let diagnostics: UiMetaDiagnostic[] = [];
let loadError: unknown | undefined;
const listeners = new Set<() => void>();
export function subscribeUiMeta(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
let uiMetaLoad: Promise<void> | null = null;

/** Shared lazy load; failed imports can be retried by the next caller. */
export function ensureUiMeta(): Promise<void> {
  if (uiMetaMap) return uiMetaLoad!;
  if (!uiMetaLoad) {
    uiMetaLoad = import('../../../schema/v1/rv-odt.ui.json').then(
      (m) => {
        const metadata = { ...(m as unknown as { default: Record<string, FieldUiMeta & TypeUiMeta> }).default };
        const errors: UiMetaDiagnostic[] = [];
        for (const [path, field] of Object.entries(metadata)) {
          if (path.includes('/properties/') && 'advanced' in field
            && (field.advanced !== true || 'group' in field)) {
            const [, component, , name] = path.split('/');
            errors.push({ component, field: name,
              message: `${component}.${name}: advanced must be true and cannot coexist with group` });
            delete metadata[path];
          }
        }
        uiMetaMap = metadata;
        diagnostics = errors;
        loadError = undefined;
        listeners.forEach(listener => listener());
      },
      (err: unknown) => { loadError = err; uiMetaLoad = null; listeners.forEach(listener => listener()); throw err; },
    );
  }
  return uiMetaLoad;
}

/** Undefined until loaded, or when the field has no presentation metadata. */
export function uiMetaOf(type: string, field: string): FieldUiMeta | undefined {
  const base = uiBaseType(type);
  return registeredMeta.get(base)?.fields?.[field] ?? uiMetaMap?.[`$defs/${base}/properties/${field}`];
}

function uiBaseType(type: string): string {
  const prefix = `$defs/${type}/`;
  const exact = registeredMeta.has(type) || getRawOdtDef(type) || getRegisteredSchema(type)
    || uiMetaMap?.[`$defs/${type}`] || Object.keys(uiMetaMap ?? {}).some(key => key.startsWith(prefix));
  return exact ? type : type.replace(/_\d+$/, '');
}

/** Registered inline metadata takes precedence over the generated file. */
export function uiTypeMetaOf(type: string): TypeUiMeta | undefined {
  const base = uiBaseType(type);
  return registeredMeta.get(base) ?? uiMetaMap?.[`$defs/${base}`];
}

export function registerUiMeta(type: string, meta: RegisteredUiMeta): void {
  registeredMeta.set(type, meta);
  if (meta.rules) registerFieldRuleDependencies(type, [...new Set(meta.rules.flatMap(ruleDependencies))]);
  listeners.forEach(listener => listener());
}

/** Validation diagnostics do not make a successful metadata import fail. */
export function uiMetaDiagnostics(): readonly UiMetaDiagnostic[] {
  return diagnostics;
}

export function uiMetaLoadError(): unknown | undefined {
  return loadError;
}

export function uiMetaLoaded(): boolean {
  return uiMetaMap !== null;
}

