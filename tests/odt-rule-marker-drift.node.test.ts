// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { splitOdt } from '../scripts/gen-odt-split.mjs';
import { fieldHasRules } from '../src/core/engine/rv-component-registry';
import { ruleDependencies } from '../src/core/engine/rv-field-rules';
import type { Rule } from '../src/core/engine/rv-field-rule-types';

const read = (name: string) => JSON.parse(readFileSync(new URL(`../schema/v1/rv-odt.${name}.json`, import.meta.url), 'utf8'));
const structure = read('structure') as { $defs: Record<string, { properties?: Record<string, { hasRules?: boolean }> }> };
const ui = read('ui') as Record<string, { rules?: Rule[] }>;

describe('generated ODT rule loading markers', () => {
  it('marks exactly every dependency of the generated UI rules, per type', () => {
    const expected = Object.fromEntries(Object.entries(ui).flatMap(([path, meta]) => {
      if (!meta.rules?.length) return [];
      expect(path).toMatch(/^\$defs\/[^/]+$/);
      return [[path.slice('$defs/'.length), [...new Set(meta.rules.flatMap(ruleDependencies))].sort()]];
    }));
    const actual = Object.fromEntries(Object.entries(structure.$defs).flatMap(([type, def]) => {
      const fields = Object.entries(def.properties ?? {}).filter(([, property]) => property.hasRules === true)
        .map(([field]) => field).sort();
      return fields.length ? [[type, fields]] : [];
    }));
    expect(actual).toEqual(expected);
  });

  it('places markers only on properties of types with rules', () => {
    function visit(value: unknown, path: string[]): void {
      if (value === null || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        if (key === 'hasRules') {
          expect(path).toHaveLength(4);
          expect(path[0]).toBe('$defs');
          expect(path[2]).toBe('properties');
          expect(ui[`$defs/${path[1]}`]?.rules?.length).toBeGreaterThan(0);
          expect(child).toBe(true);
        } else visit(child, [...path, key]);
      }
    }
    visit(structure, []);
  });

  it('reads structure markers before lazy UI metadata loads, including numbered instances', () => {
    expect(fieldHasRules('BlockageBudget', 'MaxWaitSec')).toBe(true);
    expect(fieldHasRules('BlockageBudget_2', 'MaxIdleSec')).toBe(true);
    expect(fieldHasRules('BlockageBudget', 'Scope')).toBe(false);
    expect(fieldHasRules('UnknownRuleMarkerType', 'Value')).toBe(false);
  });

  it('derives nested arithmetic, anySet and all/any/not condition dependencies', () => {
    const rules = [
      { id: 'nested', rule: 'lessThan', left: { mul: ['A', { add: ['B', 2] }] },
        right: { add: [1, { mul: ['C', 3] }] },
        when: { all: [{ field: 'D', eq: true }, { any: [{ not: { field: 'E', ne: 0 } }] }] },
        message: 'Nested.', severity: 'error' },
      { id: 'required', rule: 'anySet', fields: ['F', 'A'], when: { not: { field: 'G', eq: false } },
        message: 'Required.', severity: 'error' },
    ];
    const properties = Object.fromEntries('ABCDEFGH'.split('').map(field => [field, { type: 'number' }]));
    const source = { $defs: { Example: { properties, rules }, Plain: { properties } } };
    const before = JSON.stringify(source);
    const result = splitOdt(source);
    expect(Object.entries(result.structure.$defs.Example.properties)
      .filter(([, property]) => (property as { hasRules?: boolean }).hasRules)
      .map(([field]) => field)).toEqual('ABCDEFG'.split(''));
    expect(result.structure.$defs.Plain.properties).toEqual(properties);
    expect((result.ui['$defs/Example'] as { rules?: unknown }).rules).toEqual(rules);
    expect(JSON.stringify(source)).toBe(before);
  });
});
