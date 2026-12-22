// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { evalRules, type RuleFinding } from '../engine/rv-field-rules';
import { uiMetaLoaded, uiMetaLoadError, uiTypeMetaOf, uiMetaOf } from '../engine/rv-ui-meta';
import { makeEffectiveReader } from './rv-field-visibility';
import { getRawOdtDef, fieldHasRules } from '../engine/rv-component-registry';

export interface InspectorRuleCheck {
  unsetValue?: string | number;
  pending: string | null;
  refusal: (value: unknown) => string | null;
  warnings: (value: unknown) => string[];
}

/** Prefer the edited left operand's wording, retaining findings on every dependency. */
function orderedFindings(type: string, field: string, value: unknown,
  data: Readonly<Record<string, unknown>>, at: unknown): RuleFinding[] {
  const candidate = { ...data, [field]: value };
  return evalRules(uiTypeMetaOf(type)?.rules ?? [], makeEffectiveReader(type, candidate, at))
    .filter(finding => finding.fields.includes(field))
    .sort((a, b) => Number(b.left === field) - Number(a.left === field));
}

export function ruleCheckFor(type: string, field: string,
  data: Readonly<Record<string, unknown>>, at: unknown): InspectorRuleCheck {
  const base = type.replace(/_\d+$/, '');
  const rules = uiTypeMetaOf(base)?.rules;
  // Registered inline rules are already available, independently of the ODT file.
  const pending = rules === undefined && !uiMetaLoaded() && fieldHasRules(base, field)
    ? uiMetaLoadError() ? 'Field rules could not be loaded. Retry in the component section.' : 'Loading field rules…'
    : null;
  const declaredUnset = uiMetaOf(type, field)?.unsetValue;
  const unset = typeof declaredUnset === 'number' || typeof declaredUnset === 'string' ? declaredUnset : undefined;
  return {
    unsetValue: typeof unset === 'number' || typeof unset === 'string' ? unset : undefined,
    pending,
    refusal: value => pending ?? orderedFindings(base, field, value, data, at)
      .find(finding => finding.severity === 'error')?.message ?? null,
    warnings: value => orderedFindings(base, field, value, data, at)
      .filter(finding => finding.severity === 'warning').map(finding => finding.message),
  };
}

export function ruleRefusalFor(type: string, field: string, candidateValue: unknown,
  data: Readonly<Record<string, unknown>>, at: unknown): string | null {
  return ruleCheckFor(type, field, data, at).refusal(candidateValue);
}


/** Inline rules and types without ODT rules do not depend on the UI file. */
export function rulesReady(type: string): boolean {
  const base = type.replace(/_\d+$/, '');
  return uiMetaLoaded() || uiTypeMetaOf(base)?.rules !== undefined
    || !Object.values(getRawOdtDef(base)?.properties ?? {}).some(property => property.hasRules);
}
