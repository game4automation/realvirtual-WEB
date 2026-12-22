// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { validateUiMeta } from '../src/core/engine/rv-field-rules';
import type { Condition, Rule } from '../src/core/engine/rv-field-rule-types';
import { renderOdtSplit } from '../scripts/gen-odt-split.mjs';

type Meta = { visibleWhen?: Condition; unsetValue?: unknown; rules?: Rule[] };
type Property = Meta & { $ref?: string; signal?: string; default?: unknown; minimum?: number; maximum?: number; exclusiveMinimum?: number; anyOf?: { const?: number; minimum?: number; maximum?: number }[]; type?: string | string[]; enum?: unknown[] };
const read = (name: string): string => readFileSync(new URL(`../schema/v1/${name}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const source = JSON.parse(read('rv-odt.json')) as { $defs: Record<string, { properties?: Record<string, Property>; rules?: Rule[] }> };
const ui = JSON.parse(read('rv-odt.ui.json')) as Record<string, Meta>;

describe('schema UI metadata consistency', () => {
  it('validates every generated entry and every source visibility condition and rule', () => {
    for (const key of Object.keys(ui)) {
      const match = /^\$defs\/([^/]+)(?:\/properties\/([^/]+))?$/.exec(key);
      expect(match, key).not.toBeNull();
      const [, type, field] = match!;
      expect(source.$defs[type], key).toBeDefined();
      if (field) expect(source.$defs[type].properties?.[field], key).toBeDefined();
    }
    for (const [type, def] of Object.entries(source.$defs)) {
      const properties = def.properties ?? {};
      const known = new Set(Object.keys(properties));
      const generated = Object.fromEntries(Object.keys(properties).map(field => [field, ui[`$defs/${type}/properties/${field}`] ?? {}]));
      expect(validateUiMeta(type, generated, ui[`$defs/${type}`]?.rules, known)).toEqual([]);
      expect(validateUiMeta(type, properties, def.rules, known)).toEqual([]);
      for (const [field, property] of Object.entries(properties)) {
        for (const meta of [property, generated[field]]) {
          if (!Object.prototype.hasOwnProperty.call(meta, 'unsetValue')) continue;
          const value = meta.unsetValue;
          // plan-2561: a schema-declared reference slot has an explicit empty
          // binding, rather than a scalar sentinel. Keep scalar checks below
          // unchanged and verify the reference/default/PLC shape explicitly.
          if (property.$ref === '#/$defs/ComponentReference') {
            expect(property.signal, `${type}.${field} empty reference is a PLC slot`).toMatch(/^PLC(Input|Output)(Bool|Float|Int)$/);
            expect(property.default, `${type}.${field} empty default`).toBeNull();
            expect(value, `${type}.${field} empty binding`).toBeNull();
            continue;
          }
          const types = Array.isArray(property.type) ? property.type : [property.type];
          expect(types.some(t => t === 'null' ? value === null
            : t === 'integer' ? typeof value === 'number' && Number.isInteger(value)
            : typeof value === t), `${type}.${field} unsetValue type`).toBe(true);
          if (typeof value === 'number') {
            const inRange = (property.minimum === undefined || value >= property.minimum)
              && (property.maximum === undefined || value <= property.maximum)
              && (property.exclusiveMinimum === undefined || value > property.exclusiveMinimum);
            const union = property.anyOf;
            expect(inRange && (!union || union.some(branch => branch.const !== undefined
              ? value === branch.const
              : (branch.minimum === undefined || value >= branch.minimum)
                && (branch.maximum === undefined || value <= branch.maximum))),
            `${type}.${field} sentinel must be allowed by its schema`).toBe(true);
          }
          if (property.enum) expect(property.enum).toContain(value);
        }
      }
    }
  });

  it('keeps inline Primitive metadata out of the generated schema', () => {
    expect(source.$defs).not.toHaveProperty('Primitive');
    expect(Object.keys(ui).some(key => key === '$defs/Primitive' || key.startsWith('$defs/Primitive/'))).toBe(false);
  });

  it('matches all three generated files byte for byte', () => {
    const rendered = renderOdtSplit(read('rv-odt.json'));
    for (const part of ['structure', 'descriptions', 'ui'] as const) {
      expect(read(`rv-odt.${part}.json`), part).toBe(rendered[part]);
    }
  });
});
