// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-517 §9.1 — `web_component_schema(type?)`, the tool contract.
 *
 * Fields come from rv-odt.json, rules from the specification.md annotations
 * (lazy chunk). Beyond the structural drift test (component-schema-rules-sync),
 * the assertions here are SEMANTIC: the Drive note really states the mirrored
 * X axis, the cylinder rule really asks for a Drive on the same node — so a
 * rule block that loses its meaning fails here, not in review.
 *
 * Community-safe: no private import. The command-acceptance half (every listed
 * authorable type is taken by `editor.addComponent`) is the private-dependent
 * sibling `mcp-component-schema-authoring.test.ts`.
 */

import { describe, it, expect, vi, beforeAll } from 'vitest';
import specText from '../schema/v1/specification.md?raw';
// Side-effect import: registers every built-in component type and capability,
// exactly as a running viewer has them before any MCP call can arrive.
import '../src/core/engine/rv-scene-loader';
import {
  getRegisteredSchema,
  getTypesWithCapability,
  registerComponentSchema,
} from '../src/core/engine/rv-component-registry';
import {
  NOTES_MARKER,
  RULES_MARKER,
  describeComponentType,
  isDriveExtension,
  listComponentTypes,
  parseSpecRules,
  type ComponentSchemaInfo,
  type ComponentTypeSummary,
} from '../src/core/engine/rv-component-schema-info';
import { ensureUiMeta, registerUiMeta, uiMetaOf, uiTypeMetaOf } from '../src/core/engine/rv-ui-meta';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import type { ComponentFieldInfoExt } from '../src/core/engine/rv-component-schema-fields';
import { McpComponentSchemaTool } from '../src/plugins/mcp-bridge/rv-mcp-component-schema-tool';
import { createMcpDelegates } from '../src/plugins/mcp-bridge/rv-mcp-instances';

/** A registered inline-only type (no rv-odt `$def`) — proves the inline fallback. */
const FIXTURE = 'Plan517InlineFixture';

beforeAll(() => {
  registerComponentSchema(FIXTURE, {
    NoDefault: { type: 'number', unit: 'mm', min: 0, max: 10, exclusiveMin: 0, step: 2, options: [2, 4], integer: false, nullable: false },
    Reference: { type: 'componentRef', refType: 'Drive' },
    Hidden: { type: 'string', default: 'x', scope: 'none' },
    Mode: { type: 'enum', enumMap: { Fast: 'fast', Slow: 'slow' }, default: 'fast' },
  }, { authorable: true });
});

function tool(loader = vi.fn(async () => specText)): { t: McpComponentSchemaTool; loader: typeof loader } {
  return { t: new McpComponentSchemaTool(loader), loader };
}

async function list(t: McpComponentSchemaTool): Promise<ComponentTypeSummary[]> {
  const res = JSON.parse(await t.webComponentSchema(undefined as unknown as string)) as { types: ComponentTypeSummary[] };
  return res.types;
}

type ComponentSchemaDetail = Omit<ComponentSchemaInfo, 'fields'> & { fields: ComponentFieldInfoExt[] };

async function detail(t: McpComponentSchemaTool, type: string): Promise<ComponentSchemaDetail> {
  return JSON.parse(await t.webComponentSchema(type)) as ComponentSchemaDetail;
}

const fieldOf = (info: ComponentSchemaDetail, name: string) => info.fields.find((f) => f.name === name);
const mentions = (lines: string[], ...needles: string[]) =>
  lines.some((l) => needles.every((n) => l.includes(n)));

// Types without an rv-odt `$def` carry no description (F4: empty string).
// `WebLabel` (plan-529) is WEB-only with an inline schema, like NodeKnowledge.
// plan-522: the web-only maintenance procedure schemas (rv-maintenance-components.ts).
const INLINE_TYPES_WITHOUT_DESCRIPTION = new Set([
  'Primitive', // plan-2347: WEB-only, inline schema in rv-primitive.ts.
  'NodeKnowledge', 'WebLabel', FIXTURE,
  'LogicStep_MaintenanceProcedure', 'LogicStep_MaintenanceStep', 'LogicStep_AnimateTransform',
  'LogicStep_SetTransparency', 'LogicStep_Effect', 'LogicStep_Arrow', 'LogicStep_MaintenanceTrigger',
  'LogicStep_SetVisibility', // plan-2572: WEB-only show/hide action of a step.
  // plan-664 Phase 2: the ray sensor family is WEB-only (no Unity counterpart,
  // hence no rv-ODT `$def` — see spec-loading.test.ts), so the same empty
  // description applies. The field-level documentation of these three lives in
  // their source files; a description here needs the rv-ODT entry the Unity
  // components will bring.
  'Rangefinder', 'LaserScanner', 'RayTarget',
  // plan-559 Phase 3: the fleet scene layer is WEB-only (inline schemas in
  // src/core/fleet/scene/fleet-components.ts, see spec-loading.test.ts).
  'Fleet', 'TransferStation', 'Charger', 'WaitPoint', 'ForkliftProfile', 'BatteryProfile',
]);

describe('web_component_schema — list (F1, F7)', () => {
  it('lists every authorable type, each with a description unless it is an inline type', async () => {
    const { t } = tool();
    const types = await list(t);
    const byType = new Map(types.map((s) => [s.type, s]));
    for (const type of getTypesWithCapability('authorable')) {
      const s = byType.get(type);
      expect(s, `${type} missing from the list`).toBeTruthy();
      expect(s!.authorable).toBe(true);
      expect(s!.createVia).toBeUndefined();
      if (!INLINE_TYPES_WITHOUT_DESCRIPTION.has(type)) {
        expect(s!.description.length, `${type} has no description`).toBeGreaterThan(0);
      } else {
        expect(s!.description).toBe('');
      }
    }
    expect(types.map((s) => s.type)).toEqual([...types.map((s) => s.type)].sort((a, b) => a.localeCompare(b)));
  });

  it('Kinematic is listed as NOT authorable, with the tool that creates it', async () => {
    const { t } = tool();
    const kin = (await list(t)).find((s) => s.type === 'Kinematic');
    expect(kin).toMatchObject({ authorable: false, createVia: 'editor.kinematize' });
  });

  it.each([['RobotIK', 'ik.robot.rig'], ['IKPath', 'ik.path.create'], ['IKTarget', 'ik.target.add']])(
    '%s advertises its Create-via command and stays non-authorable', async (type, createVia) => {
      const entries = await list(tool().t);
      expect(entries.find(entry => entry.type === type)).toMatchObject({ authorable: false, createVia });
    },
  );

  it('the list call never loads the specification (lazy chunk)', async () => {
    const { t, loader } = tool();
    await list(t);
    await t.webComponentSchema('');
    expect(loader).not.toHaveBeenCalled();
    await detail(t, 'Drive');
    await detail(t, 'Sensor');
    expect(loader).toHaveBeenCalledTimes(1); // loaded once, then cached
  });

  it('requiresDriveOnSameNode is the SAME function the inspector gate uses', async () => {
    const { t } = tool();
    for (const s of await list(t)) {
      expect(s.requiresDriveOnSameNode, s.type).toBe(isDriveExtension(s.type));
    }
    const types = new Map((await list(t)).map((s) => [s.type, s]));
    expect(types.get('Drive_Cylinder')!.requiresDriveOnSameNode).toBe(true);
    expect(types.get('Drive')!.requiresDriveOnSameNode).toBe(false);
  });
});

describe('web_component_schema — detail (F2, F5, F6)', () => {
  it('Drive: Direction enum is the raw wire enum; a note states LinearX = three.js −X', async () => {
    const info = await detail(tool().t, 'Drive');
    const dir = fieldOf(info, 'Direction')!;
    expect(dir.type).toBe('enum');
    expect(dir.enum).toEqual(['LinearX', 'LinearY', 'LinearZ', 'RotationX', 'RotationY', 'RotationZ', 'Virtual']);
    expect(dir.enum).not.toContain('0');
    expect(dir.description.length).toBeGreaterThan(0);
    expect(mentions(info.notes, 'LinearX', '−X'), JSON.stringify(info.notes)).toBe(true);
    expect(fieldOf(info, 'TargetSpeed')).toMatchObject({ type: 'number', default: 100 });
  });

  it('Drive_Cylinder: needs a Drive on the same node; MinPos/MaxPos/TimeOut/TimeIn present', async () => {
    const info = await detail(tool().t, 'Drive_Cylinder');
    expect(info.requiresDriveOnSameNode).toBe(true);
    for (const f of ['MinPos', 'MaxPos', 'TimeOut', 'TimeIn']) expect(fieldOf(info, f), f).toBeTruthy();
    expect(fieldOf(info, 'MaxPos')).toMatchObject({ type: 'number', default: 100 });
    expect(mentions(info.rules, '`Drive`', 'same node'), JSON.stringify(info.rules)).toBe(true);
    expect(fieldOf(info, 'Out')!.type).toBe('ComponentReference');
  });

  it('TransportSurface: DriveReference.refType is Drive; a note names the findInParent fallback', async () => {
    const info = await detail(tool().t, 'TransportSurface');
    expect(fieldOf(info, 'DriveReference')!.refType).toBe('Drive');
    expect(mentions(info.notes, 'DriveReference', 'findInParent'), JSON.stringify(info.notes)).toBe(true);
    expect(fieldOf(info, 'TransportDirection')).toMatchObject({ type: 'Vector3', unityCoords: true });
  });

  it('Drive_Gear: MasterDrive.refType is Drive', async () => {
    const info = await detail(tool().t, 'Drive_Gear');
    expect(fieldOf(info, 'MasterDrive')!.refType).toBe('Drive');
    expect(mentions(info.rules, 'GearFactor')).toBe(true);
  });

  // plan-2808 P1: the rule names StoredPathValue (scene-path string in Unity exports, address object in Web saves)
  // and the no-effect-across-placements limit instead of "plain scene-path STRING".
  it('Kinematic: Parent carries no refType; rules explain StoredPathValue and the placement limit', async () => {
    const info = await detail(tool().t, 'Kinematic');
    expect(info).toMatchObject({ authorable: false, createVia: 'editor.kinematize' });
    const parent = fieldOf(info, 'Parent')!;
    expect(parent.type).toBe('string');
    expect(parent.refType).toBeUndefined();
    expect(mentions(info.rules, '`Parent`', '`StoredPathValue`', 'scene-path string'), JSON.stringify(info.rules)).toBe(true);
    expect(mentions(info.rules, '`Kinematic.Parent`', 'no effect across placements'), JSON.stringify(info.rules)).toBe(true);
    expect(mentions(info.rules, '`KinematicParentEnable`')).toBe(true);
  });

  it('Source: ThisObjectAsMU carries no refType; a rule explains the name/path string', async () => {
    const info = await detail(tool().t, 'Source');
    expect(fieldOf(info, 'ThisObjectAsMU')!.refType).toBeUndefined();
    expect(mentions(info.rules, '`ThisObjectAsMU`', 'STRING') || mentions(info.rules, '`ThisObjectAsMU`', 'string'))
      .toBe(true);
  });

  it('Group: described from its rv-odt $def, description names Group_1', async () => {
    const info = await detail(tool().t, 'Group');
    expect(info.description).toContain('Group_1');
    expect(info.description).not.toMatch(/'Group1'/);
    expect(fieldOf(info, 'GroupName')).toMatchObject({ type: 'string', default: 'Group' });
    expect(fieldOf(info, 'GroupName')!.description.length).toBeGreaterThan(0);
    expect(mentions(info.rules, '`Group_N`')).toBe(true);
  });

  it('returns effective limits and reference metadata on real component fields', async () => {
    const { t } = tool();
    const budget = await detail(t, 'BlockageBudget');
    expect(fieldOf(budget, 'MaxWaitSec')).toMatchObject({ nullable: true, exclusiveMin: 0 });
    expect(fieldOf(await detail(t, 'PackPattern'), 'Reference')).toMatchObject({
      type: 'ComponentReference', refTarget: 'node',
    });
    expect(fieldOf(await detail(t, 'SignalFault'), 'Target')!.refSignalTypes).toEqual([
      'PLCInputBool', 'PLCOutputBool', 'PLCInputFloat', 'PLCOutputFloat', 'PLCInputInt', 'PLCOutputInt',
    ]);
    expect(fieldOf(await detail(t, 'Drive_Simple'), 'Speed')).toMatchObject({
      signal: 'PLCOutputFloat', scaleField: 'ScaleSpeed',
    });
    expect(fieldOf(await detail(t, 'SceneSettings'), 'fixedTimeStepHz')).toMatchObject({
      min: 60, max: 1000, options: [60, 100, 250, 500, 1000],
    });
    expect(fieldOf(await detail(t, 'SignalConnector'), 'Bit')).toMatchObject({
      type: 'integer', min: 0, max: 31, step: 1, integer: true,
    });
    expect(fieldOf(await detail(t, 'NodeKnowledge'), 'Author')!.enumMap).toEqual({
      agent: 'agent', user: 'user',
    });
    expect(fieldOf(await detail(t, 'MotionAxis'), 'Sign')!.enumMap).toEqual({ '1': 1, '-1': -1 });
    const drive = await detail(t, 'Drive');
    expect(fieldOf(drive, 'Direction')!.enumMap).toHaveProperty('LinearX', 'LinearX');
    // Prose output remains exactly the specification parser's output.
    const prose = parseSpecRules(specText).get('Drive')!;
    expect(drive.rules).toEqual(prose.rules);
    expect(drive.notes).toEqual(prose.notes);
    const plain = fieldOf(await detail(t, 'Group'), 'GroupName')!;
    for (const key of ['min', 'max', 'exclusiveMin', 'nullable', 'step', 'integer',
      'options', 'refTarget', 'refSignalTypes', 'scaleField', 'enumMap']) {
      expect(plain).not.toHaveProperty(key);
    }
  });

  it('MotionGroup: constraints are enriched without an ODT index group', async () => {
    const info = await detail(tool().t, 'MotionGroup');
    expect(fieldOf(info, 'Velocity')).toMatchObject({ min: 5e-324 });
  });

  it('inline fixture: exact field set and metadata from the registered schema', async () => {
    const info = await detail(tool().t, FIXTURE);
    expect(info.fields).toEqual([
      { name: 'NoDefault', type: 'number', unit: 'mm', min: 0, max: 10, exclusiveMin: 0, step: 2, options: [2, 4], description: '' },
      { name: 'Reference', type: 'ComponentReference', refType: 'Drive', description: '' },
      { name: 'Hidden', type: 'string', default: 'x', scope: 'none', description: '' },
      { name: 'Mode', type: 'enum', default: 'fast', enum: ['Fast', 'Slow'], enumMap: { Fast: 'fast', Slow: 'slow' }, description: '' },
    ]);
    expect(info).toMatchObject({ authorable: true, description: '', rules: [], notes: [] });
  });

  it('preserves the original detail shape for ComponentReference structures', async () => {
    const expected = describeComponentType('ComponentReference', specText);
    expect(expected).not.toBeNull();
    expect(await detail(tool().t, 'ComponentReference')).toEqual(expected);
  });

  it('describes ParametricComponent item fields despite unmappable Params siblings', async () => {
    expect(() => describeComponentType('ParametricComponent', specText)).not.toThrow();
    const info = describeComponentType('ParametricComponent', specText)!;
    expect(info.fields.find(field => field.name === 'Params')?.itemFields).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Default', type: 'number or boolean or string' }),
      expect.objectContaining({ name: 'Group', default: 'General' }),
    ]));
    expect(info.fields.find(field => field.name === 'Materials')?.itemFields).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'Name', type: 'string', minLength: 1 }),
      expect.objectContaining({ name: 'ContentHash', type: 'string', minLength: 1 }),
    ]));
    expect(fieldOf(await detail(tool().t, 'ParametricComponent'), 'Materials')?.itemFields)
      .toEqual(info.fields.find(field => field.name === 'Materials')?.itemFields);
  });

  it('NodeKnowledge (inline): enums complete', async () => {
    const info = await detail(tool().t, 'NodeKnowledge');
    expect(fieldOf(info, 'Author')!.enum).toEqual(['agent', 'user']);
    expect(fieldOf(info, 'Confidence')!.enum).toEqual(['observed', 'inferred', 'unverified']);
    expect(info.fields.map((f) => f.name).sort()).toEqual(['Author', 'Confidence', 'Note', 'NodeIdAtWrite', 'UpdatedAt'].sort());
  });

  it('every F5 type carries at least one rule', () => {
    for (const type of ['Drive', 'Drive_Cylinder', 'Drive_Simple', 'Drive_Gear', 'Kinematic', 'Group',
      'TransportSurface', 'Sensor', 'Source', 'MU', 'Grip']) {
      const info = describeComponentType(type, specText);
      expect(info, type).not.toBeNull();
      expect(info!.rules.length, `${type} has no rule`).toBeGreaterThan(0);
    }
  });

  it('unknown type → error + availableTypes', async () => {
    const res = JSON.parse(await tool().t.webComponentSchema('NoSuchThing')) as { error: string; availableTypes: string[] };
    expect(res.error).toContain('NoSuchThing');
    expect(res.availableTypes).toEqual(listComponentTypes().map((s) => s.type));
    expect(res.availableTypes).toContain('Drive');
  });

  it('returns file UI metadata and preserves specification prose', async () => {
    const t = tool().t;
    const fault = await detail(t, 'SignalFault');
    expect(fieldOf(fault, 'StuckValue')?.visibleWhen).toEqual({ field: 'FaultType', in: ['StuckFalse', 'StuckTrue'] });
    const writer = await detail(t, 'MUDataWriter');
    expect(fieldOf(writer, 'Field')?.group).toBe('Data');
    const budget = await detail(t, 'BlockageBudget');
    expect((await detail(t, 'SignalConnector')).visibility).toBe('code');
    expect(budget.fieldRules).toEqual(uiTypeMetaOf('BlockageBudget')?.rules);
    expect(budget.fieldRules?.length).toBeGreaterThan(0);
    const prose = parseSpecRules(specText).get('BlockageBudget');
    expect(budget.rules).toEqual(prose?.rules ?? []);
    expect(budget.notes).toEqual(prose?.notes ?? []);
  });

  it('returns registered inline metadata, descriptor groups and code visibility together', async () => {
    const type = 'CodeVisibilityFixture';
    registerComponentSchema(type, {
      Value: { type: 'number', group: 'Descriptor group' },
      Mode: { type: 'string' },
    }, { authorable: false });
    registerUiMeta(type, {
      fields: { Value: { group: 'Metadata group', visibleWhen: { field: 'Mode', eq: 'fast' }, unsetValue: 0 } },
      rules: [{ id: 'fixture-limit', rule: 'lessThan', left: 'Value', right: 10, message: 'Below ten.', severity: 'error' }],
    });
    fieldRendererRegistry.registerVisibility(type, () => true);
    const info = await detail(tool().t, type);
    expect(fieldOf(info, 'Value')).toMatchObject({
      group: 'Descriptor group', visibleWhen: { field: 'Mode', eq: 'fast' }, unsetValue: 0, visibility: 'code',
    });
    expect(info.visibility).toBe('code');
    expect(info.fieldRules).toEqual(uiTypeMetaOf(type)?.rules);
  });

  it('list queries load descriptions as before, but no UI metadata or specification', async () => {
    const ui = vi.fn(async () => undefined);
    const prose = vi.fn(async () => specText);
    const descriptions = vi.fn(async () => undefined);
    await list(new McpComponentSchemaTool(prose, undefined, ui, descriptions));
    expect(ui).not.toHaveBeenCalled();
    expect(prose).not.toHaveBeenCalled();
    expect(descriptions).toHaveBeenCalledTimes(1);
  });

  it('a UI load failure preserves fields and prose, names its file and retries', async () => {
    const ui = vi.fn().mockRejectedValueOnce(new Error('UI chunk 404')).mockImplementation(ensureUiMeta);
    const t = new McpComponentSchemaTool(async () => specText, undefined, ui);
    const first = JSON.parse(await t.webComponentSchema('Drive'));
    expect(first.fields.length).toBeGreaterThan(0);
    expect(first.rules).toEqual(parseSpecRules(specText).get('Drive')!.rules);
    expect(first.notes).toEqual(parseSpecRules(specText).get('Drive')!.notes);
    expect(first.warning).toContain('rv-odt.ui.json');
    await t.webComponentSchema('Drive');
    expect(ui).toHaveBeenCalledTimes(2);
  });

  it('specification and description failures preserve UI metadata and combine warnings', async () => {
    const fail = async () => { throw new Error('chunk 404'); };
    const t = new McpComponentSchemaTool(fail, undefined, ensureUiMeta, fail);
    const info = JSON.parse(await t.webComponentSchema('BlockageBudget'));
    expect(info.fields.length).toBeGreaterThan(0);
    expect(info.fieldRules).toEqual(uiTypeMetaOf('BlockageBudget')?.rules);
    expect(info.fieldRules.length).toBeGreaterThan(0);
    expect(info.rules).toEqual([]);
    expect(info.warning).toContain('rv-odt.descriptions.json');
    expect(info.warning).toContain('rules unavailable: specification could not be loaded');
    const fault = await detail(t, 'SignalFault');
    expect(fieldOf(fault, 'StuckValue')?.visibleWhen).toEqual(uiMetaOf('SignalFault', 'StuckValue')?.visibleWhen);
  });

  it('a failing spec load still answers the fields, with a warning, and retries next time', async () => {
    const loader = vi.fn()
      .mockRejectedValueOnce(new Error('chunk 404'))
      .mockResolvedValue(specText);
    const t = new McpComponentSchemaTool(loader);
    const first = JSON.parse(await t.webComponentSchema('Drive')) as ComponentSchemaInfo & { warning?: string };
    expect(first.fields.length).toBeGreaterThan(0);
    expect(first.rules).toEqual([]);
    expect(first.warning).toBeTruthy();
    const second = await detail(t, 'Drive');
    expect(second.rules.length).toBeGreaterThan(0);
    expect(loader).toHaveBeenCalledTimes(2);
  });
});

describe('web_component_schema — production wiring', () => {
  it('is announced through the delegate list and loads the real spec chunk lazily', async () => {
    const delegates = createMcpDelegates(() => undefined);
    const inst = delegates['McpComponentSchemaTool'] as McpComponentSchemaTool;
    expect(inst).toBeInstanceOf(McpComponentSchemaTool);
    const info = await detail(inst, 'Drive_Cylinder');
    expect(info.rules.length).toBeGreaterThan(0);
  });
});

/**
 * plan-2047 §9.1b — the consumer-level proof that a letter-suffixed Section-7
 * subnumber (`#### 7a.11b TransportGuided`) reaches the agent.
 *
 * This is deliberately NOT a regex unit test: what a heading grammar accepts
 * says nothing about what `web_component_schema` hands out. Before the fix
 * `parseSpecRules` dropped the whole section, so an agent following the tool's
 * own "Read before editor.addComponent" got NO authoring rules for
 * `TransportGuided` and no warning either (the `rules unavailable` warning only
 * covers a specification that could not be loaded at all).
 */
describe('web_component_schema — letter-suffixed spec subnumbers (plan-2047)', () => {
  it('describeComponentType("TransportGuided") carries its authoring rules', () => {
    const info = describeComponentType('TransportGuided', specText);
    expect(info, 'TransportGuided is not describable').not.toBeNull();
    expect(info!.rules.length, 'TransportGuided has no authoring rule').toBeGreaterThan(0);
    // Semantic anchor, so a rule block that loses its meaning fails here:
    // the guide starts at the origin along +X and takes its speed from the Drive.
    expect(mentions(info!.rules, 'Drive', 'speed')).toBe(true);
  });

  it('the tool answers non-empty rules for TransportGuided, without a warning', async () => {
    const res = JSON.parse(await tool().t.webComponentSchema('TransportGuided')) as
      ComponentSchemaInfo & { warning?: string };
    expect(res.warning).toBeUndefined();
    expect(res.rules.length).toBeGreaterThan(0);
  });

  it('every letter-suffixed Section-7 heading resolves to its type name', () => {
    // Derived from the specification itself, not from a hand-kept list: every
    // `#### 7x.N<letter>` heading must be understood by the parser's grammar.
    const suffixed = [...specText.matchAll(/^#### (7[a-g]\.\d+[a-z]) (\S+)[ \t]*$/gm)]
      .map((m) => ({ sub: m[1], type: m[2] }));
    expect(suffixed.length, 'the spec has no letter-suffixed subnumber any more').toBeGreaterThanOrEqual(3);
    expect(suffixed.map((s) => s.sub)).toEqual(expect.arrayContaining(['7a.11b', '7a.71b', '7a.38b']));
    // The grammar is checked where it bites: a section that carries a marker
    // must appear in the parser's map. (A section WITHOUT a rules/notes block is
    // legitimately absent — per the parser contract there is no empty block.)
    const parsed = parseSpecRules(specText);
    const sections = specText.split(/^(?=#### 7[a-g]\.)/m);
    for (const { sub, type } of suffixed) {
      const body = sections.find((s) => s.startsWith(`#### ${sub} `));
      expect(body, `section ${sub} not found`).toBeTruthy();
      if (!body!.includes(RULES_MARKER) && !body!.includes(NOTES_MARKER)) continue;
      expect(parsed.has(type), `parser dropped the block under ${sub} ${type}`).toBe(true);
    }
  });
});


it('reports advanced on a registered ODT field', async () => {
  const activate = vi.fn();
  const features = {
    pendingFeatureForComponentType: () => null,
    pendingAuthorableComponentTypes: () => new Set<string>(),
    ensureForComponentTypes: activate,
    activate,
  };
  const viewer = { features } as unknown as import('../src/core/rv-viewer').RVViewer;
  const t = new McpComponentSchemaTool(async () => specText, () => viewer);
  const info = JSON.parse(await t.webComponentSchema('IKPath'));
  expect(info.fields.find((f: { name: string }) => f.name === 'DebugPath')).toMatchObject({ advanced: true });
  expect(info.fields.find((f: { name: string }) => f.name === 'DrawPath').advanced).toBeUndefined();
  expect(activate).not.toHaveBeenCalled();
});

it('queries a declared pending type without registering its schema or activating its feature', async () => {
  const activate = vi.fn();
  const features = {
    pendingFeatureForComponentType: (type: string) => type === 'SignalConnector' ? 'signal-connector' : null,
    pendingAuthorableComponentTypes: () => new Set(['SignalConnector']),
    ensureForComponentTypes: activate,
    activate,
  };
  expect(getRegisteredSchema('SignalConnector')).toBeUndefined();
  const viewer = { features } as unknown as import('../src/core/rv-viewer').RVViewer;
  const t = new McpComponentSchemaTool(async () => specText, () => viewer);
  const info = JSON.parse(await t.webComponentSchema('SignalConnector'));
  expect(info).toMatchObject({ type: 'SignalConnector', authorable: true, feature: 'signal-connector' });
  expect(info.fields.length).toBeGreaterThan(0);
  expect(getRegisteredSchema('SignalConnector')).toBeUndefined();
  expect(activate).not.toHaveBeenCalled();
});
