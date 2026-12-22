// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import odt from '../schema/v1/rv-odt.json';
import structure from '../schema/v1/rv-odt.structure.json';
import deferred from '../schema/v1/rv-odt.deferred.json';
import { getStructItemFields, loadSchemaFromSpec, type OdtProperty, type OdtComponentDef, type ComponentSchema } from '../src/core/engine/rv-component-registry';
import { canonicalFieldNameOf, describeComponentType } from '../src/core/engine/rv-component-schema-info';
import { canonicalFieldName, stringConstraintRejection, type StringConstraintFields } from '../src/core/engine/rv-string-constraints.mjs';
import { buildStringConstraintIndex } from '../src/core/engine/rv-string-constraint-index.mjs';
import { structListRejection } from '../src/core/hmi/component-commands';

const keys = ['pattern', 'patternHint', 'minLength', 'maxLength'] as const;
const defs = structure.$defs as unknown as Record<string, OdtComponentDef & OdtProperty>;
const groups = ['components', 'structure', 'signals', 'logicSteps', 'recording', 'connections'] as const;

// Independent raw-schema walk: includes unsupported referenced nullable strings so
// they cannot silently disappear merely because the mapper does not support them.
function guardFields(properties: Record<string, OdtProperty>, mapped: ComponentSchema,
  allDefs: Record<string, OdtComponentDef & OdtProperty>, path: string, fallbackLists: string[] = []): string[] {
  const errors: string[] = [];
  for (const [name, raw] of Object.entries(properties)) {
    const referenced = raw.$ref?.startsWith('#/$defs/') ? allDefs[raw.$ref.slice(8)] : undefined;
    const p = { ...referenced, ...raw };
    const location = `${path}.${name}`;
    if (keys.some(key => p[key] !== undefined)) {
      if (mapped[name]?.type !== 'string') errors.push(`${location}: constrained non-string descriptor`);
      for (const key of keys) if (mapped[name]?.[key] !== p[key]) errors.push(`${location}: lost ${key}`);
      if (p.pattern !== undefined) {
        if (!p.patternHint?.trim()) errors.push(`${location}: missing patternHint`);
        try { new RegExp(p.pattern, 'u'); } catch { errors.push(`${location}: invalid pattern`); }
      }
    }
    if (p.type === 'array' && p.items?.type === 'object' && p.items.properties) {
      // The caller supplies component types, including fixture definitions.
      let itemSchema: ComponentSchema | null;
      try { itemSchema = getStructItemFields(path, name); }
      catch {
        fallbackLists.push(location);
        const list = buildStringConstraintIndex({ $defs: allDefs, components: { [path]: {} } })
          .get(path)?.lists.find(list => list.name === name);
        const indexed = Object.fromEntries((list?.itemFields ?? []).map(field => [field.name, { ...field, type: 'string' as const }]));
        errors.push(...guardFields(p.items.properties, indexed, allDefs, `${location}[]`, fallbackLists));
        const described = describeComponentType(path, null)?.fields.find(field => field.name === name)?.itemFields;
        for (const [itemName, rawItem] of Object.entries(p.items.properties)) {
          const ref = rawItem.$ref?.startsWith('#/$defs/') ? allDefs[rawItem.$ref.slice(8)] : undefined;
          const item = { ...ref, ...rawItem };
          if (!keys.some(key => item[key] !== undefined)) continue;
          const reported = described?.find(field => field.name === itemName);
          for (const key of keys) {
            if (reported?.[key] !== item[key]) errors.push(`${location}[].${itemName}: schema output lost ${key}`);
          }
          // Check only string constraints; an unconstrained union sibling must not fail this guard.
          const candidates = ['', '!', '1bad', 'x'.repeat((item.maxLength ?? 0) + 1)];
          for (const candidate of candidates) {
            const reason = stringConstraintRejection(item, candidate);
            if (reason && structListRejection(path, name, [{ [itemName]: candidate }]) !== `${name}[0].${itemName}: ${reason}`) {
              errors.push(`${location}[].${itemName}: constraint not enforced on write`);
            }
          }
        }
        continue;
      }
      errors.push(...guardFields(p.items.properties, itemSchema ?? {}, allDefs, `${location}[]`, fallbackLists));
    }
  }
  return errors;
}

const constraints: StringConstraintFields = { pattern: 'abc', patternHint: 'Contains abc', minLength: 1, maxLength: 9 };
function withFixture(run: () => void) {
  const names = ['__StringConstraints2454', '__StringConstraints2454Scalar', '__StringConstraints2454Nullable'];
  for (const name of names) expect(defs[name]).toBeUndefined();
  defs.__StringConstraints2454Scalar = { type: 'string', ...constraints };
  defs.__StringConstraints2454Nullable = { type: ['string', 'null'], ...constraints };
  defs.__StringConstraints2454 = {
    aliases: { Rows: ['LegacyRows'], Plain: ['OldPlain'] },
    properties: {
      Plain: { type: 'string', ...constraints },
      Nullable: { type: ['string', 'null'], ...constraints },
      Ref: { $ref: '#/$defs/__StringConstraints2454Scalar', maxLength: 4 },
      Rows: { type: 'array', items: { type: 'object', properties: { Name: { type: 'string', ...constraints } } } },
    },
  };
  try { run(); } finally { for (const name of names) delete defs[name]; }
}

describe('schema string constraint mapping', () => {
  it('maps scalars, nullable strings, scalar refs and struct fields; local keywords win independently', () => withFixture(() => {
    const mapped = loadSchemaFromSpec('__StringConstraints2454');
    expect(mapped.Plain).toMatchObject({ type: 'string', ...constraints });
    expect(mapped.Nullable).toMatchObject({ type: 'string', nullable: true, ...constraints });
    expect(mapped.Ref).toMatchObject({ type: 'string', ...constraints, maxLength: 4 });
    expect(getStructItemFields('__StringConstraints2454', 'Rows')?.Name).toMatchObject(constraints);
    expect(guardFields(defs.__StringConstraints2454.properties!, mapped, defs, '__StringConstraints2454')).toEqual([]);
  }));

  it('resolves primary names, ordered aliases, unknown names and dedup-suffixed struct lists', () => withFixture(() => {
    expect(canonicalFieldName(defs.__StringConstraints2454, 'Rows')).toBe('Rows');
    expect(canonicalFieldName(defs.__StringConstraints2454, 'LegacyRows')).toBe('Rows');
    expect(canonicalFieldName(defs.__StringConstraints2454, 'missing')).toBe('missing');
    expect(canonicalFieldName(undefined, 'missing')).toBe('missing');
    expect(canonicalFieldName({ properties: { Rows: {}, LegacyRows: {} }, aliases: { Rows: ['LegacyRows'] } }, 'LegacyRows')).toBe('LegacyRows');
    expect(canonicalFieldNameOf('__StringConstraints2454_2', 'LegacyRows')).toBe('Rows');
    expect(getStructItemFields('__StringConstraints2454_2', 'LegacyRows')).toEqual(getStructItemFields('__StringConstraints2454', 'Rows'));
  }));

  it('adds metadata and ordered itemFields to schema output while preserving existing keys', () => withFixture(() => {
    const info = describeComponentType('__StringConstraints2454', null)!;
    expect(info.fields[0]).toEqual({ name: 'Plain', type: 'string', description: '', ...constraints });
    expect(info.fields.find(f => f.name === 'Ref')).toMatchObject({ ...constraints, maxLength: 4 });
    expect(info.fields.find(f => f.name === 'Rows')).toEqual({
      name: 'Rows', type: 'object[]', description: '',
      itemFields: [{ name: 'Name', type: 'string', description: '', ...constraints }],
    });
    expect(info).toMatchObject({ type: '__StringConstraints2454', rules: [], notes: [], requiresDriveOnSameNode: false });
  }));

  it('guards the whole schema against lost constraints, unsupported descriptors and invalid patterns (R1/R8)', () => {
    const types = new Set(groups.flatMap(group => Object.keys(odt[group])));
    const allDefs = odt.$defs as unknown as typeof defs;
    const deferredDefs = deferred as Record<string, OdtComponentDef>;
    const usedDeferredTypes = new Set<string>();
    const fallbackLists: string[] = [];
    for (const type of types) {
      const isDeferred = Object.hasOwn(deferredDefs, type);
      const mapped = isDeferred ? loadSchemaFromSpec(type, deferredDefs[type]) : loadSchemaFromSpec(type);
      if (isDeferred) usedDeferredTypes.add(type);
      expect(guardFields(allDefs[type].properties ?? {}, mapped, allDefs, type, fallbackLists), type).toEqual([]);
    }
    expect([...usedDeferredTypes].sort()).toEqual(['IntegratedReference']);
    // Keep the complete fallback list visible; Materials.Name / ContentHash (minLength: 1) map normally.
    expect(fallbackLists).toEqual(['ParametricComponent.Params']);
  });

  it('detects constrained enum/json/typeFrom fields and nullable scalar refs that the mapper cannot carry', () => withFixture(() => {
    for (const bad of [
      { type: 'string', enum: ['abc'], ...constraints },
      { type: 'object', minLength: 1 },
      { type: 'string', typeFrom: 'Type', ...constraints },
      { $ref: '#/$defs/__StringConstraints2454Nullable' },
    ] satisfies OdtProperty[]) {
      defs.__StringConstraints2454.properties = { Bad: bad };
      let errors: string[];
      try { errors = guardFields({ Bad: bad }, loadSchemaFromSpec('__StringConstraints2454'), defs, '__StringConstraints2454'); }
      catch { errors = ['unsupported property type']; }
      expect(errors.length).toBeGreaterThan(0);
    }
    expect(guardFields({ Bad: { type: 'string', pattern: '[' } }, { Bad: { type: 'string', pattern: '[' } }, defs, '__StringConstraints2454'))
      .toEqual(['__StringConstraints2454.Bad: missing patternHint', '__StringConstraints2454.Bad: invalid pattern']);
  }));

  it('indexes only component fields and constrained struct subfields, retaining aliases and ref overrides', () => withFixture(() => {
    const index = buildStringConstraintIndex({ $defs: defs, components: { __StringConstraints2454: {} } });
    expect([...index.keys()]).toEqual(['__StringConstraints2454']);
    expect(index.get('__StringConstraints2454')?.fields).toEqual([
      { name: 'Plain', aliases: ['OldPlain'], nullable: false, ...constraints },
      { name: 'Nullable', aliases: [], nullable: true, ...constraints },
      { name: 'Ref', aliases: [], nullable: false, ...constraints, maxLength: 4 },
    ]);
    expect(index.get('__StringConstraints2454')?.lists).toEqual([{ name: 'Rows', aliases: ['LegacyRows'], itemFields: [
      { name: 'Name', aliases: [], nullable: false, ...constraints },
    ] }]);
    const realIndex = buildStringConstraintIndex(odt);
    expect(realIndex.has('ComponentReference')).toBe(false);
    expect(realIndex.get('MUData')?.lists[0].itemFields[0].name).toBe('Name');
    expect(realIndex.get('ParametricComponent')?.lists.length).toBeGreaterThan(0);
  }));
});
