// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * operator-panel-json-schema.test.ts — plan-555 9.5: the operator panel JSON
 * schema (completion / hover only) cannot drift from the validator, and every
 * snippet expands to a valid device.
 */

import { describe, expect, it } from 'vitest';
import { IEC_CAP, IEC_LAMP } from '../src/core/hmi/shared-sx';
import { ROW_ALIGNS, ROW_VALIGNS, ROW_DIVIDERS, STATUS_ICONS, STATUS_TONES, validateOperatorPanelConfig, validateOperatorPanelConfigIssues, UNKNOWN_COMMAND_SUFFIX, operatorPanelSignals, type PanelRowConfig } from '../src/core/hmi/operator-devices/operator-panel-model';
import { OPERATOR_PANEL_JSON_SCHEMA } from '../src/core/hmi/operator-devices/operator-panel-json-schema';
import { OPERATOR_PANEL_SNIPPETS } from '../src/core/hmi/operator-devices/operator-panel-snippets';
import { createOperatorPanelJsonContext, operatorPanelRuleIssues } from '../src/core/hmi/operator-devices/operator-panel-json-context';
import { parseWebOperatorPanelConfig } from '../src/core/engine/rv-extras-validator';

type SchemaNode = { $ref?: string; properties?: Record<string, SchemaNode>; items?: SchemaNode; enum?: readonly unknown[] };
const schema = OPERATOR_PANEL_JSON_SCHEMA as unknown as SchemaNode & { definitions: Record<string, SchemaNode> };

function resolve(node: SchemaNode): SchemaNode {
  let n = node;
  while (n.$ref) n = schema.definitions[n.$ref.replace('#/definitions/', '')];
  return n;
}

/** Every key of `value` must have a schema entry (recursively). Returns the missing paths. */
function missingKeys(value: unknown, node: SchemaNode, path: string, out: string[]): string[] {
  const n = resolve(node);
  if (Array.isArray(value)) {
    value.forEach((v, i) => { if (n.items) missingKeys(v, n.items, `${path}[${i}]`, out); else out.push(`${path}[${i}]`); });
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      const child = n.properties?.[k];
      if (!child) out.push(`${path}.${k}`);
      else missingKeys(v, child, `${path}.${k}`, out);
    }
  }
  return out;
}

// Fixtures of web-operator-panel.test.tsx (CELL / STATION) and operator-devices.test.tsx (MINI).
const CELL = {
  version: 1, id: 'cell-panel', title: 'Cell',
  buttons: [
    { label: 'Start', signal: 'S_Start', capColor: 'green', lamp: { signal: 'L_Run', color: 'green' }, row: 1, col: 1 },
    { label: 'Stop', signal: 'S_Stop', capColor: 'black', row: 1, col: 2 },
  ],
  selectors: [
    { label: 'Mode', variant: 'knob', signal: 'S_Auto', positions: [{ legend: 'Hand', value: false }, { legend: 'Auto', value: true }], row: 2, col: 1 },
  ],
  estops: [{ label: 'E-stop', signal: 'S_EStop', row: 2, col: 2 }],
  stackLight: [{ name: 'Red', signal: 'L_Fault', color: 'red' }, { name: 'Green', signal: 'L_Run', color: 'green' }],
  status: [
    { kind: 'fault', tone: 'fault', text: 'FAULT', when: { signal: 'S_EStop', is: false } },
    { kind: 'running', tone: 'ok', text: 'RUNNING', when: { signal: 'L_Run', is: true } },
    { kind: 'idle', tone: 'neutral', text: 'READY' },
  ],
};
const STATION = { ...CELL, id: 'station-panel', title: 'Station', buttons: [CELL.buttons[1]], selectors: [], estops: [] };
const MINI = {
  version: 1, id: 'mini-panel', title: 'Mini panel', columns: 2,
  buttons: [{ label: 'Start', signal: 'S_Start', capColor: 'green', lamp: { signal: 'S_Run', color: 'green' }, row: 1, col: 1 }],
  selectors: [],
  estops: [{ label: 'E-stop', signal: 'S_Estop', lamp: { signal: 'S_EstopLamp', color: 'yellow' }, row: 1, col: 2 }],
  stackLight: [{ name: 'Green', signal: 'S_Run', color: 'green' }],
  status: [
    { kind: 'running', tone: 'ok', text: 'RUNNING', when: { signal: 'S_Run', is: true } },
    { kind: 'idle', tone: 'action', text: 'press START' },
  ],
};
/** Every optional field once, so their schema entries are checked too. */
const FULL = {
  ...CELL, width: 320, position: { x: 10, y: 20 }, columns: 3, headerEstop: 0,
  rows: [{ row: 1, align: 'center', divider: 'above', title: 'Controls' }],
  buttons: [{ ...CELL.buttons[0], legend: 'GO', separated: true, lamp: { signal: 'L', color: 'green', simDriven: false, flashWhen: { any: [{ not: { signal: 'A', is: true } }, { all: [{ signal: 'B', is: false }] }] } } }],
  selectors: [{ ...CELL.selectors[0], caption: 'Mode', lamp: { signal: 'L', color: 'blue' } }],
  estops: [{ ...CELL.estops[0], normallyClosed: true, lamp: { signal: 'L', color: 'red' } }],
  stackLight: [{ ...CELL.stackLight[0], simDriven: true }],
  chips: [{ label: 'Mode', text: 'HAND', when: { signal: 'S_Auto', is: false }, tone: 'warn' }],
  status: [{ kind: 'fault', tone: 'fault', icon: 'error', text: 'FAULT', step: 1, when: { signal: 'S_EStop', is: false } }],
  restart: { hint: 'Restart', steps: ['Reset', 'Start'] },
};

const def = (name: string) => schema.definitions[name].properties!;

describe('plan-555 9.5 — operator panel JSON schema', () => {
  it('enums are the validator constants', () => {
    expect(def('button').capColor.enum).toEqual(Object.keys(IEC_CAP));
    expect(def('lamp').color.enum).toEqual(Object.keys(IEC_LAMP));
    expect(def('towerSegment').color.enum).toEqual(Object.keys(IEC_LAMP));
    expect(def('status').tone.enum).toEqual([...STATUS_TONES]);
    expect(def('status').icon.enum).toEqual([...STATUS_ICONS]);
    expect(def('selector').variant.enum).toEqual(['knob', 'key']);
    expect(def('chip').tone.enum).toEqual(['warn', 'neutral']);
    expect(def('row').align.enum).toEqual([...ROW_ALIGNS]);
    expect(def('row').divider.enum).toEqual([...ROW_DIVIDERS]);
  });

  it('every key of the test fixtures (CELL, STATION, MINI) and of a full config has a schema entry', () => {
    for (const [name, cfg] of Object.entries({ CELL, STATION, MINI, FULL })) {
      expect(validateOperatorPanelConfig(cfg).errors, name).toEqual([]);
      expect(missingKeys(cfg, schema, name, []), name).toEqual([]);
    }
  });

  it('every property carries a description (hover)', () => {
    const undocumented: string[] = [];
    const walk = (props: Record<string, SchemaNode & { description?: string }> | undefined, at: string) => {
      for (const [k, v] of Object.entries(props ?? {})) {
        if (!v.description && !v.$ref && at !== 'position') undocumented.push(`${at}.${k}`);
      }
    };
    walk(schema.properties as never, 'root');
    for (const [name, d] of Object.entries(schema.definitions)) walk(d.properties as never, name);
    expect(undocumented).toEqual([]);
  });
});

describe('plan-2285 — row formatting validation and JSON context', () => {
  it('preserves rows through parsing and validation without adding defaults', () => {
    const rows: PanelRowConfig[] = [
      { row: 2, align: 'spread', divider: 'below', title: 'Readouts' },
      { row: 1, align: 'center', divider: 'above', title: 'Controls' },
    ];
    const input = { ...CELL, rows };
    const parsed = parseWebOperatorPanelConfig(JSON.stringify(input));
    expect(parsed.errors).toEqual([]);
    const result = validateOperatorPanelConfig(parsed.raw);
    expect(result.errors).toEqual([]);
    expect(result.config).toEqual(input);
    expect(result.config?.rows).toEqual(rows);
    expect(validateOperatorPanelConfig(input).config).toBe(input);
    expect(validateOperatorPanelConfig(CELL)).toEqual({ config: CELL, errors: [] });
    expect(validateOperatorPanelConfig(CELL).config).not.toHaveProperty('rows');
  });

  it('accepts every enum, optional fields, empty rows and a 40-character title', () => {
    const rows = [
      ...ROW_ALIGNS.map((align) => [{ row: 1, align }]),
      ...ROW_DIVIDERS.map((divider) => [{ row: 2, divider }]),
      ...ROW_VALIGNS.map((valign) => [{ row: 1, valign }]),
      [{ row: 1 }], [{ row: 1, title: 'T'.repeat(40) }], [],
    ];
    for (const entry of rows) {
      expect(validateOperatorPanelConfig({ ...CELL, rows: entry }).errors).toEqual([]);
    }
  });

  it.each([0, -1, 1.5, '1', null, undefined, 3])('rejects invalid or out-of-range row %s at its JSON path', (row) => {
    const result = validateOperatorPanelConfig({ ...CELL, rows: [{ row: 1 }, { row }] });
    expect(result.config).toBeNull();
    expect(result.errors.some((e) => e.startsWith('rows[1].row '))).toBe(true);
  });

  it('rejects duplicate entries at the second row path', () => {
    expect(validateOperatorPanelConfig({ ...CELL, rows: [{ row: 1 }, { row: 1 }] }).errors)
      .toEqual(['rows[1].row already configured by rows[0]']);
  });

  it('rejects an unoccupied row below the highest device row', () => {
    const cfg = { ...STATION, buttons: [{ ...CELL.buttons[0], row: 1 }, { ...CELL.buttons[1], row: 3 }], rows: [{ row: 2 }] };
    expect(validateOperatorPanelConfig(cfg).errors).toEqual(['rows[0].row must hold at least one device']);
  });

  it.each(['buttons', 'selectors', 'estops', 'sliders', 'readouts'] as const)('counts %s as occupied device rows', (kind) => {
    const device = {
      buttons: CELL.buttons[0], selectors: CELL.selectors[0], estops: CELL.estops[0],
      sliders: { label: 'Speed', signal: 'S_Speed', min: 0, max: 100, row: 1, col: 1 },
      readouts: { label: 'Actual speed', signal: 'L_Speed', row: 1, col: 1 },
    }[kind];
    const cfg = { ...CELL, buttons: [], selectors: [], estops: [], [kind]: [{ ...device, row: 3 }], rows: [{ row: 3 }] };
    expect(validateOperatorPanelConfig(cfg).errors).toEqual([]);
  });

  it.each([
    { entry: { row: 1, align: 'left' }, path: 'align' },
    { entry: { row: 1, divider: 'both' }, path: 'divider' },
    { entry: { row: 1, valign: 'top' }, path: 'valign' },
    { entry: { row: 1, title: 'T'.repeat(41) }, path: 'title' },
    { entry: { row: 1, title: 42 }, path: 'title' },
  ])('reports invalid $path at its JSON path', ({ entry, path }) => {
    const result = validateOperatorPanelConfig({ ...CELL, rows: [{ row: 2 }, entry] });
    expect(result.config).toBeNull();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatch(new RegExp(`^rows\\[1\\]\\.${path} `));
  });

  it('uses the list/object validation paths for malformed rows', () => {
    expect(validateOperatorPanelConfig({ ...CELL, rows: {} }).errors).toEqual(['rows must be an array']);
    expect(validateOperatorPanelConfig({ ...CELL, rows: [null] }).errors).toEqual(['rows[0] must be an object']);
  });

  it.each([false, true])('reports the second title on a shared boundary (reverse order: %s)', (reverse) => {
    const rows = [{ row: 1, divider: 'below', title: 'First' }, { row: 2, divider: 'above', title: 'Second' }];
    if (reverse) rows.reverse();
    expect(validateOperatorPanelConfig({ ...CELL, rows }).errors)
      .toEqual(['rows[1].title boundary already titled by rows[0]']);
    expect(validateOperatorPanelConfig({ ...CELL, rows: rows.map((r, i) => i === 1 ? { ...r, title: undefined } : r) }).errors)
      .toEqual([]);
    expect(validateOperatorPanelConfig({ ...CELL, rows: rows.map((r) => ({ ...r, title: undefined })) }).errors)
      .toEqual([]);
  });

  it.each([undefined, 'none'])('places a caption without a divider above the row (%s)', (divider) => {
    expect(validateOperatorPanelConfig({ ...CELL, rows: [
      { row: 1, divider: 'below', title: 'First' }, { row: 2, divider, title: 'Second' },
    ] }).errors).toEqual(['rows[1].title boundary already titled by rows[0]']);
  });

  it('exposes row schema, snippets and exact rule paths through the inspector context', () => {
    const context = createOperatorPanelJsonContext('inmemory://operator-panel-rows', null);
    expect(context.schema).toBe(OPERATOR_PANEL_JSON_SCHEMA);
    expect(context.snippets?.some((s) => s.arrayKey === 'rows')).toBe(true);
    expect(OPERATOR_PANEL_JSON_SCHEMA.definitions.row.properties.row.minimum).toBe(1);
    expect(OPERATOR_PANEL_JSON_SCHEMA.definitions.row.properties.title.maxLength).toBe(40);
    expect(context.validate?.(JSON.stringify({ ...CELL, rows: [{ row: 1 }, { row: 2, align: 'left' }] })))
      .toEqual([{ path: ['rows', 1, 'align'], message: 'rows[1].align must be one of start, center, spread (got "left")', severity: 'error' }]);
  });
});

/** Expands Monaco snippet placeholders: `${1:x}` → x, `${1|a,b|}` → a, `$1` → ''. */
function expandSnippet(body: string): string {
  return body
    .replace(/\$\{\d+\|([^,|]*)[^}]*\|\}/g, '$1')
    .replace(/\$\{\d+:([^}]*)\}/g, '$1')
    .replace(/\$\d+/g, '');
}

describe('plan-555 9.5 — snippets', () => {
  it('offers device, status, chip and row-formatting snippets', () => {
    expect(OPERATOR_PANEL_SNIPPETS.map((s) => s.arrayKey).sort())
      .toEqual(['buttons', 'buttons', 'chips', 'estops', 'links', 'notes', 'rows', 'selectors', 'status']);
    // No stack-light snippet: the panel shows no stack light any more (2026-11-19), so none is offered.
    expect(OPERATOR_PANEL_SNIPPETS.some((s) => s.arrayKey === 'stackLight')).toBe(false);
  });

  it('each expands to a valid element — only its signal names are unknown', () => {
    for (const sn of OPERATOR_PANEL_SNIPPETS) {
      const element = JSON.parse(expandSnippet(sn.body)) as Record<string, unknown>;
      const cfg = { version: 1, id: 'p', title: 'P', buttons: sn.arrayKey === 'rows' ? [CELL.buttons[0]] : [], selectors: [], estops: [], stackLight: [], status: [], [sn.arrayKey]: [element] };
      const { errors } = validateOperatorPanelConfig(cfg, () => false);
      // A command button and a link name no signal, so nothing is unknown to the validator.
      if (sn.arrayKey !== 'notes' && sn.arrayKey !== 'links' && sn.label !== 'Command button') expect(errors.length, sn.label).toBeGreaterThan(0);
      expect(errors.filter((e) => !/ not found in model$/.test(e)), sn.label).toEqual([]);
      expect(missingKeys(cfg, schema, sn.label, []), sn.label).toEqual([]);
    }
  });
});


describe('operator panel notes', () => {
  it.each([[[]], [[{ text: 'Guidance' }]], [[{ text: 'T'.repeat(200), tone: 'caution' }]], [[{ text: 'Guidance', tone: 'info', icon: 'warning' }]]])('accepts notes %j without inserting defaults', (notes) => {
    const input = { ...CELL, notes };
    expect(validateOperatorPanelConfig(input)).toEqual({ config: input, errors: [] });
    expect(missingKeys(input, schema, 'notes', [])).toEqual([]);
  });
  it.each([{}, { text: '' }, { text: '   ' }, { text: 42 }, { text: 'T'.repeat(201) }, { text: 'Guide', tone: 'alarm' }, { text: 'Guide', icon: 'error' }])('rejects invalid note %j', (note) => {
    const result = validateOperatorPanelConfig({ ...CELL, notes: [note] });
    expect(result.config).toBeNull();
    expect(result.errors[0]).toMatch(/^notes\[0\]\.(text|tone|icon) /);
  });
  it('validates note containers and exposes editor completion', () => {
    expect(validateOperatorPanelConfig({ ...CELL, notes: {} }).errors).toEqual(['notes must be an array']);
    expect(validateOperatorPanelConfig({ ...CELL, notes: [null] }).errors).toEqual(['notes[0] must be an object']);
    expect(OPERATOR_PANEL_JSON_SCHEMA.definitions.note.properties.text.maxLength).toBe(200);
    expect(createOperatorPanelJsonContext('inmemory://notes', null).snippets?.some((s) => s.arrayKey === 'notes')).toBe(true);
  });
});


describe('plan-2319 — command buttons', () => {
  const base = { version: 1, id: 'p', title: 'P', selectors: [], estops: [], stackLight: [], status: [] };
  const btn = { label: 'Reset', capColor: 'white', row: 1, col: 1 };
  const check = (b: Record<string, unknown>, hasCommand?: (id: string) => boolean) =>
    validateOperatorPanelConfigIssues({ ...base, buttons: [b] }, () => true, hasCommand);

  it('accepts a command button without a signal', () => {
    const r = check({ ...btn, command: 'sim.reset' });
    expect(r.issues).toEqual([]);
    expect(r.config?.buttons[0].command).toBe('sim.reset');
  });
  it('a button with both or neither of signal/command is a structural error', () => {
    expect(check({ ...btn }).issues.map((i) => `${i.pathText} ${i.message}`)).toEqual(['buttons[0] button needs signal or command']);
    expect(check({ ...btn, signal: 'S', command: 'sim.reset' }).issues.map((i) => i.message)).toEqual(["must have either 'signal' or 'command', not both"]);
    expect(check({ ...btn, command: '' }).issues.map((i) => i.message)).toEqual(['must be a non-empty string']);
  });
  it('an unknown command id is reported only as the editor warning, a known one is silent', () => {
    expect(check({ ...btn, command: 'x.y' }, () => true).issues).toEqual([]);
    const unknown = check({ ...btn, command: 'x.y' }, () => false).issues;
    expect(unknown).toHaveLength(1);
    expect(unknown[0].path).toEqual(['buttons', 0, 'command']);
    expect(unknown[0].message.endsWith(UNKNOWN_COMMAND_SUFFIX)).toBe(true);
    const rule = operatorPanelRuleIssues(JSON.stringify({ ...base, buttons: [{ ...btn, command: 'no.such.command' }] }), null);
    expect(rule.map((i) => i.severity)).toEqual(['warning']);
  });
  it('signal inventory and the schema know the field', () => {
    const cfg = validateOperatorPanelConfigIssues({ ...base, buttons: [{ ...btn, command: 'sim.reset' }] }).config!;
    expect(operatorPanelSignals(cfg)).toEqual([]);
    expect(missingKeys({ ...base, buttons: [{ ...btn, command: 'sim.reset' }] }, schema, 'command', [])).toEqual([]);
  });
});
