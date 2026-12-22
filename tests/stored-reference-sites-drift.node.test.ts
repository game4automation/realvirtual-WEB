// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Derive coverage from the actual schema and bake tables, not from visitor fixtures. */
import { describe, expect, it } from 'vitest';
import odt from '../schema/v1/rv-odt.json';
import { PATH_FIELDS, NAME_FIELDS } from '../src/core/engine/rv-node-path-rewrite.mjs';
import { REFERENCE_BAKE_TARGETS } from '../src/core/engine/rv-bake-survival';
import { inventoryStoredReferences, NON_NODE_REFERENCE_FIELDS } from '../src/core/engine/rv-stored-reference-sites';

interface Schema { $ref?: string; refType?: string; properties?: Record<string, Schema>; items?: Schema }
const defs = odt.$defs as unknown as Record<string, Schema>;
const indexed = Object.keys(defs).filter(name => name !== 'ComponentReference');
function leaves(schema: Schema, trail: Array<string | number> = [], resolving = new Set<string>()): Array<Array<string | number>> {
  if (schema.$ref === '#/$defs/ComponentReference' || schema.refType) return [schema.items ? [...trail, 0] : trail];
  if (schema.$ref?.startsWith('#/$defs/')) {
    const name = schema.$ref.slice(8); return resolving.has(name) || !defs[name] ? [] : leaves(defs[name], trail, new Set([...resolving, name]));
  }
  if (schema.items) return leaves(schema.items, [...trail, 0], resolving);
  return Object.entries(schema.properties ?? {}).flatMap(([key, child]) => leaves(child, [...trail, key], resolving));
}
function makeValue(trail: Array<string | number>, value: unknown): unknown {
  if (!trail.length) return value;
  const [key, ...rest] = trail;
  return typeof key === 'number' ? [makeValue(rest, value)] : { [key]: makeValue(rest, value) };
}
function mini(component: string, value: unknown) {
  return { scenes: [{ nodes: [0, 1], extras: { realvirtual: { idVersion: 1 } } }], nodes: [
    { extras: { realvirtual: { NodeId: 'owner', [component]: value } } }, { extras: { realvirtual: { NodeId: 'target' } } },
  ] };
}
const logicalField = (field: string) => field.split('.').filter(key => !/^\d+$/.test(key)).join('.');
function fieldValue(field: string, value: unknown) {
  const trail: Array<string | number> = [];
  for (const segment of field.split('.')) { trail.push(segment); if (segment === 'steps' || segment === 'connections') trail.push(0); }
  return makeValue(trail, value);
}

describe('stored reference inventory drift guard', () => {
  it('keeps the generated schema coverage non-vacuous', () => {
    const count = indexed.reduce((n, component) => {
      expect(defs[component]).toBeDefined();
      return n + 2 * leaves(defs[component]).length;
    }, 0);
    // Current canonical schema yields 590 typed/untyped reference cases (2026-11-25).
    expect(count).toBeGreaterThanOrEqual(590);
  });
  for (const component of indexed) for (const trail of leaves(defs[component])) {
    for (const typed of [true, false]) it(`schema ${component}.${trail.join('.')} (${typed ? 'typed' : 'untyped'})`, () => {
      const value = { ...(typed ? { type: 'ComponentReference' } : {}), address: '#target' };
      const sites = inventoryStoredReferences(mini(component, makeValue(trail, value))).sites;
      expect(sites, `${component}.${trail.join('.')}`).toContainEqual(expect.objectContaining({ address: '#target', owner: expect.objectContaining({ component }) }));
    });
  }
  for (const entry of [...PATH_FIELDS, ...NAME_FIELDS]) it(`visitor table ${entry.component}.${entry.field}`, () => {
    for (const value of ['Owner/Target', { address: '#target' }]) {
      const sites = inventoryStoredReferences(mini(entry.component, fieldValue(entry.field, 'shape' in entry && entry.shape === 'pathArray' ? [value] : value))).sites;
      expect(sites.some(site => site.owner.component === entry.component && logicalField(site.owner.field ?? '') === entry.field)).toBe(true);
    }
  });
  for (const entry of REFERENCE_BAKE_TARGETS.filter(row => ['pathString', 'ref', 'refArray'].includes(row.kind))) {
    it(`bake target ${entry.component}.${entry.field}`, () => {
      const value = entry.kind === 'pathString' ? 'Owner/Target' : entry.kind === 'refArray'
        ? [{ type: 'ComponentReference', address: '#target' }] : { type: 'ComponentReference', address: '#target' };
      const sites = inventoryStoredReferences(mini(entry.component, fieldValue(entry.field, value))).sites;
      // No implicit exception for GroupNamePrefix: these are active legacy references.
      expect(sites.some(site => site.owner.component === entry.component && logicalField(site.owner.field ?? '') === entry.field), `${entry.component}.${entry.field}`).toBe(true);
    });
  }
  it('documents every deliberate non-node namespace exclusion with a reason and leaves its values intact', () => {
    expect(NON_NODE_REFERENCE_FIELDS.map(entry => `${entry.component}.${entry.field}`)).toEqual([
      'Path.id', 'Path.successors', 'PathBlock.host', 'PathBlock.hostPathId', 'PathBlock.frontPathId', 'Chain.NameChainElement',
    ]);
    for (const entry of NON_NODE_REFERENCE_FIELDS) {
      expect(entry.reason.length).toBeGreaterThan(20);
      const document = mini(entry.component, fieldValue(entry.field, entry.field === 'successors' ? ['route-next'] : 'route-name'));
      const before = JSON.stringify(document); expect(inventoryStoredReferences(document).sites).toEqual([]); expect(JSON.stringify(document)).toBe(before);
    }
  });
});
