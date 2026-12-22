// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * spec-tables-sync.test.ts — SSOT drift guard (plan-187, F14).
 *
 * specification.md Section 7 contains human-readable field tables per component.
 * They are declared NON-normative (rv-odt.json is normative), but they must not
 * drift: this test parses every Section-7 table and checks field names, types,
 * defaults and enum values against rv-odt.json. When it fails, fix the spec
 * prose (or, for an intentional format change, update JSON + baseline + prose
 * together).
 */

import { describe, it, expect } from 'vitest';
import specText from '../schema/v1/specification.md?raw';
import rvOdt from '../schema/v1/rv-odt.json';
import releaseGates from '../release-gates.json';
import { releasedGateIds } from '../scripts/lib/rv-release-gates.mjs';

// Published tables follow the customer audience even when Vitest enables development gates.
const publishedGates = new Set(releasedGateIds(releaseGates, 'customer'));

interface OdtProperty {
  type?: string | string[];
  $ref?: string;
  items?: { $ref?: string; type?: string };
  enum?: string[];
  enumGates?: Record<string, string>;
  default?: unknown;
}
interface OdtDef { properties?: Record<string, OdtProperty> }
const doc = rvOdt as unknown as {
  $defs: Record<string, OdtDef>;
  components: Record<string, unknown>;
  signals: Record<string, unknown>;
  logicSteps: Record<string, unknown>;
  structure: Record<string, unknown>;
  recording: Record<string, unknown>;
  connections: Record<string, unknown>;
};
const DEFS = doc.$defs;
/** Indexed types (Section 7a-7e, 7g), plus the Commercial PLC motion definitions (plan-2669 P2a). */
const ALL_TYPES = [
  ...Object.keys(doc.components),
  ...Object.keys(doc.logicSteps),
  ...Object.keys(doc.signals),
  ...Object.keys(doc.structure),
  ...Object.keys(doc.recording),
  ...Object.keys(doc.connections),
  'MotionGroup',
  'MotionFrame',
  'MotionTarget',
];

/** Expected type-cell text for a JSON property (the table grammar). */
function expectedTypeCell(p: OdtProperty): string {
  if (Array.isArray(p.type)) return p.type.join(' or ');
  if (p.$ref === '#/$defs/ComponentReference') return 'ComponentReference';
  if (p.$ref === '#/$defs/Vector3') return 'Vector3';
  if (p.$ref === '#/$defs/Vector2') return 'Vector2';
  if (p.$ref === '#/$defs/ActiveOnly') return 'ActiveOnly';
  if (p.type === 'array') {
    if (p.items?.$ref === '#/$defs/ComponentReference') return 'ComponentReference[]';
    if (p.items?.type) return `${p.items.type}[]`;
    return 'array';
  }
  if (Array.isArray(p.enum)) {
    const values = p.enum.filter(value => {
      const gate = p.enumGates?.[value];
      return !gate || publishedGates.has(gate);
    });
    return `enum(${values.join(', ')})`;
  }
  return p.type ?? '?';
}

/** Expected default-cell text: JSON literal, or '-' when no default. */
function expectedDefaultCell(p: OdtProperty): string {
  return p.default === undefined ? '-' : JSON.stringify(p.default);
}

interface ParsedRow { field: string; type: string; def: string; desc: string }

/** Heading regex for a Section-7 subsection: `#### 7a.3 <Name>` (groups 7a-7g). */
/**
 * The heading number may carry a letter suffix (`7a.71b`).
 *
 * A component inserted next to the one it belongs with gets `Nb` rather than
 * forcing a renumber of the twenty headings after it: `GripLoad` sits beside
 * `7a.71 DynamicAxis` because that is where a reader looks for it. The number
 * is a position marker; the NAME is the identity, and the name is still
 * matched exactly and its table still compared field by field.
 *
 * Before this, a correct and complete subsection read as a MISSING one, which
 * is the worst answer a drift guard can give: it sends the next reader off to
 * write a section that is already there.
 */
function headingRegexFor(name: string): RegExp {
  return new RegExp(`^#### 7[a-g]\\.\\d+[a-z]? ${name}\\s*$`, 'm');
}

/** Parse the Section-7 subsection for one component: heading `#### 7x.N <Name>`
 *  followed (eventually) by a markdown table `| Field | Type | Default | ... |`. */
function parseComponentTable(name: string): ParsedRow[] | null {
  const m = headingRegexFor(name).exec(specText);
  if (!m) return null;
  const start = m.index + m[0].length;
  const boundaries = [
    specText.indexOf('\n#### ', start),
    specText.indexOf('\n### ', start),
    specText.indexOf('\n## 8.', start),
  ].filter((i) => i !== -1);
  const end = boundaries.length > 0 ? Math.min(...boundaries) : Infinity;
  const section = specText.slice(start, end === Infinity ? undefined : end);

  const rows: ParsedRow[] = [];
  let inTable = false;
  for (const line of section.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('|')) { if (inTable) break; continue; }
    const cells = t.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length < 3) continue;
    if (cells[0] === 'Field') { inTable = true; continue; }       // header
    if (/^-+$/.test(cells[0].replace(/\s/g, ''))) continue;        // separator
    if (!inTable) continue;
    rows.push({
      field: cells[0].replace(/`/g, ''),
      type: cells[1],
      def: cells[2],
      desc: cells[3] ?? '',
    });
  }
  return rows;
}

describe('specification.md Section 7 tables match rv-odt.json (SSOT drift guard)', () => {
  it('keeps development-only enum values out of the entire published row', () => {
    const field = rvOdt.$defs.MotionGroup.properties.PoseConvention;
    expect(field.enum).toContain('ZUpEulerZYZ');
    expect(field.enumGates.ZUpEulerZYZ).toBe('plc.motion.posRef');
    expect(publishedGates.has(field.enumGates.ZUpEulerZYZ)).toBe(false);
    const row = parseComponentTable('MotionGroup')!.find(r => r.field === 'PoseConvention');
    expect(row?.type).toBe('enum(YUpEulerXYZ, ZUpEulerZYX)');
    expect(row?.desc).not.toContain('ZUpEulerZYZ');
  });

  it('spec documents every type in the rv-odt.json index groups', () => {
    for (const name of ALL_TYPES) {
      expect(headingRegexFor(name).test(specText),
        `specification.md Section 7 is missing a subsection for '${name}'`).toBe(true);
    }
  });

  it.each(ALL_TYPES.map((n) => [n] as const))('Section-7 table for %s matches rv-odt.json', (name) => {
    const props = DEFS[name]?.properties ?? {};
    const fieldNames = Object.keys(props);
    const rows = parseComponentTable(name);

    if (fieldNames.length === 0) {
      // Empty component (Sink): no table required.
      expect(rows === null || rows.length === 0).toBe(true);
      return;
    }

    expect(rows, `no field table found for '${name}'`).not.toBeNull();
    const byField = new Map(rows!.map((r) => [r.field, r]));

    // 1. Same field set (no missing, no extra rows).
    expect([...byField.keys()].sort()).toEqual([...fieldNames].sort());

    // 2. Type cell and default cell match the JSON definition exactly.
    //    Description texts are informative (F13) — only checked for presence,
    //    NOT compared, so rewording never becomes a CI failure.
    for (const [field, p] of Object.entries(props)) {
      const row = byField.get(field)!;
      expect(row.type, `type cell for ${name}.${field}`).toBe(expectedTypeCell(p));
      expect(row.def, `default cell for ${name}.${field}`).toBe(expectedDefaultCell(p));
      expect(row.desc.length, `description cell for ${name}.${field} must not be empty`).toBeGreaterThan(0);
    }
  });
});
