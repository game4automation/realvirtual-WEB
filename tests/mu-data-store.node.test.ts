// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import * as ts from 'typescript';
import { Object3D } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MUDataStore, RVMUData, createMUDataHooks, isMUDataValue, defaultMUDataValue,
  convertMUDataValue, validateMUDataFields,
  MU_DATA_TYPE_MISMATCH, MU_DATA_UNKNOWN_FIELD, MU_DATA_FIELD_TYPE_CONFLICT, MU_DATA_INVALID_FIELDS,
  type MUDataConfig, type MUDataField, type MUDataType,
} from '../src/core/engine/rv-mu-data';
import {
  applySchema, getRawOdtDef, getSchemaDefaults, getStructItemFields, loadSchemaFromSpec,
  type ComponentContext,
} from '../src/core/engine/rv-component-registry';
import {
  emitLogicalSpawn, emitLogicalConsume, emitSimReset,
  installMuLifecycleHooks, uninstallMuLifecycleHooks,
  type LogicalMU, type MuLifecycleHooks,
} from '../src/core/engine/rv-mu-lifecycle-hooks';
import { clearAllProblems, getProblems, subscribeProblems } from '../src/core/hmi/problems-store';
import * as pureRules from '../src/core/engine/rv-mu-data-types';

const scope = {};
const stores: MUDataStore[] = [];
const components: RVMUData[] = [];
const installations: MuLifecycleHooks[] = [];
afterEach(() => {
  for (const hooks of installations) uninstallMuLifecycleHooks(scope, hooks);
  for (const component of components) component.dispose();
  for (const store of stores) store.clear();
  stores.length = components.length = installations.length = 0;
  clearAllProblems();
});

function field(Name = 'Code', Type: MUDataType = 'Text', Default = defaultMUDataValue(Type)): MUDataField {
  return { Name, Type, Default, ShowOnLabel: true };
}
function config(): MUDataConfig {
  return { Fields: [field('Code', 'Text', 'initial'), field('Count', 'Int', 1), field('Weight', 'Float', 1.5), field('OK', 'Bool', false)] };
}
function store(): MUDataStore {
  const result = new MUDataStore();
  stores.push(result);
  return result;
}
function logicalMU(id: number, node = new Object3D(), isInstanced = false): LogicalMU {
  return { id, node, isInstanced, logicalLifecycleEnded: false };
}
function install(target: MUDataStore, resolve: Parameters<typeof createMUDataHooks>[1]): void {
  const hooks = createMUDataHooks(target, resolve);
  installations.push(hooks);
  installMuLifecycleHooks(scope, hooks);
}
function component(context: ComponentContext, fields: MUDataField[]): RVMUData {
  const result = new RVMUData(new Object3D());
  components.push(result);
  // The real loader reads the normalized rv_extras from userData.realvirtual.
  result.node.userData.realvirtual = { MUData: { Fields: fields } };
  applySchema(result as unknown as Record<string, unknown>, RVMUData.schema, result.node.userData.realvirtual.MUData);
  result.init(context);
  return result;
}

describe('MU data pure type and field rules', () => {
  it('the runtime re-exports the very same rules the editor consumes', () => {
    expect(isMUDataValue).toBe(pureRules.isMUDataValue);
    expect(defaultMUDataValue).toBe(pureRules.defaultMUDataValue);
    expect(convertMUDataValue).toBe(pureRules.convertMUDataValue);
    expect(validateMUDataFields).toBe(pureRules.validateMUDataFields);
  });
  it.each<[MUDataType, unknown, boolean]>([
    ['Int', 4, true], ['Int', -4, true], ['Int', 4.1, false], ['Int', '4', false],
    ['Int', NaN, false], ['Int', Infinity, false], ['Int', false, false],
    ['Float', 4, true], ['Float', -4.125, true], ['Float', NaN, false],
    ['Float', Infinity, false], ['Float', -Infinity, false], ['Float', '4.1', false],
    ['Bool', true, true], ['Bool', false, true], ['Bool', 0, false], ['Bool', 'true', false],
    ['Text', '', true], ['Text', 'x'.repeat(256), true], ['Text', 'x'.repeat(257), false],
    ['Text', 42, false], ['Text', null, false], ['Text', {}, false],
  ])('%s validates %j as %s without coercion', (type, value, valid) => {
    expect(isMUDataValue(type, value)).toBe(valid);
  });

  it('accepts empty lists and at most 32 uniquely named fields', () => {
    expect(validateMUDataFields([])).toBeNull();
    const fields = Array.from({ length: 32 }, (_, i) => field(`Field${i}`));
    expect(validateMUDataFields(fields)).toBeNull();
    expect(validateMUDataFields([...fields, field('Extra')])?.code).toBe(MU_DATA_INVALID_FIELDS);
    expect(validateMUDataFields([field('_Code1'), field('constructor'), field('__proto__')])).toBeNull();
  });

  it.each(['', '1Code', 'Code-1', 'Code space', 'Code.dot', 'A\n', 'ä'])('rejects invalid field name %j', name => {
    expect(validateMUDataFields([field(name)])?.code).toBe(MU_DATA_INVALID_FIELDS);
  });

  it('rejects duplicate names, malformed shape, unknown type and invalid defaults', () => {
    expect(validateMUDataFields([field(), field()])?.code).toBe(MU_DATA_INVALID_FIELDS);
    for (const malformed of [null, {}, 'Fields', [null], [{}], [{ ...field(), ShowOnLabel: 1 }]]) {
      expect(validateMUDataFields(malformed)?.code).toBe(MU_DATA_INVALID_FIELDS);
    }
    for (const invalid of [{ ...field(), Type: 'Date' }, field('Count', 'Int', 1.5), field('Weight', 'Float', Infinity)]) {
      expect(validateMUDataFields([invalid])?.code).toBe(MU_DATA_TYPE_MISMATCH);
    }
  });

  it('preserves valid same-type values and only Int -> Float across different types', () => {
    const types: MUDataType[] = ['Text', 'Int', 'Float', 'Bool'];
    const values = { Text: '123', Int: 12, Float: 12.5, Bool: true };
    for (const from of types) for (const to of types) {
      expect(convertMUDataValue(values[from], from, to)).toBe(
        from === to || (from === 'Int' && to === 'Float') ? values[from] : defaultMUDataValue(to),
      );
    }
    expect(convertMUDataValue(12, 'Float', 'Int')).toBe(0);
    expect(convertMUDataValue(1.5, 'Int', 'Float')).toBe(0);
    expect(convertMUDataValue('x'.repeat(257), 'Text', 'Text')).toBe('');
  });
});

describe('MUDataStore', () => {
  it.each<MUDataType>(['Text', 'Int', 'Float', 'Bool'])('keeps null/absent %s defaults unset across writes, spawn and reset', Type => {
    const target = store();
    const cfg: MUDataConfig = { Fields: [
      { Name: 'Absent', Type, ShowOnLabel: true },
      { Name: 'Null', Type, Default: null, ShowOnLabel: true },
      { Name: 'Explicit', Type, Default: defaultMUDataValue(Type), ShowOnLabel: true },
    ] };
    expect(validateMUDataFields(cfg.Fields)).toBeNull();
    expect(convertMUDataValue(null, Type, 'Text')).toBeNull();
    expect(convertMUDataValue(undefined, Type, 'Int')).toBeNull();
    const hooks = createMUDataHooks(target, () => cfg);
    const mu = logicalMU(1);
    hooks.onLogicalSpawn!(mu, mu.node);
    expect(target.get(1, 'Absent')).toBeUndefined();
    expect(target.get(1, 'Null')).toBeUndefined();
    expect(target.get(1, 'Explicit')).toBe(defaultMUDataValue(Type));
    const changed = vi.fn(); target.onChange(changed);
    expect(target.set(1, 'Null', defaultMUDataValue(Type), 'writer')).toBe(true);
    expect(changed).toHaveBeenCalledExactlyOnceWith(1, 'Null', defaultMUDataValue(Type), 'writer');
    expect(target.set(1, 'Absent', null, 'writer')).toBe(false);
    hooks.onLogicalSpawn!(logicalMU(2), mu.node);
    expect(target.get(2, 'Null')).toBeUndefined();
    hooks.onSimReset!(); hooks.onLogicalSpawn!(mu, mu.node);
    expect(target.get(1, 'Null')).toBeUndefined();
    expect(target.get(1, 'Explicit')).toBe(defaultMUDataValue(Type));
  });

  it('copies start values and field metadata independently per engine MU id', () => {
    const target = store();
    const template = config();
    expect(target.initialize(1, template)).toBe(true);
    target.initialize(2, template);
    const metadata = target.fields(1);
    expect(metadata).toEqual(template.Fields);
    expect(metadata).not.toBe(template.Fields);
    expect(metadata[0]).not.toBe(template.Fields[0]);
    expect(metadata).not.toBe(target.fields(2));
    expect(Object.isFrozen(metadata)).toBe(true);
    expect(Object.isFrozen(metadata[0])).toBe(true);
    expect(target.fields(1)).toBe(metadata);
    template.Fields[0].Default = 'edited';
    template.Fields[0].Type = 'Bool';
    expect(target.set(1, 'Code', 'changed', 'writer')).toBe(true);
    expect(target.get(1, 'Code')).toBe('changed');
    expect(target.get(2, 'Code')).toBe('initial');
    expect(target.fields(1)[0].Default).toBe('initial');
    expect(target.get(1, 'Weight')).toBe(1.5);
    expect(target.get(1, 'OK')).toBe(false);
  });

  it('uses maps safely even for valid identifiers inherited by plain objects', () => {
    const target = store();
    target.initialize(1, { Fields: [field('__proto__'), field('constructor')] });
    expect(target.set(1, '__proto__', 'value', 'writer')).toBe(true);
    expect(target.get(1, '__proto__')).toBe('value');
    expect(target.get(1, 'toString')).toBeUndefined();
  });

  it('rejects type mismatches without rounding, mutation or change notification', () => {
    const target = store();
    target.initialize(7, config());
    const changed = vi.fn();
    target.onChange(changed);
    for (const [name, invalid] of [['Count', 1.9], ['Weight', Infinity], ['Code', 'x'.repeat(257)], ['OK', 1]] as const) {
      const previous = target.get(7, name);
      expect(target.set(7, name, invalid, 'station')).toBe(false);
      expect(target.get(7, name)).toBe(previous);
    }
    expect(changed).not.toHaveBeenCalled();
    expect(getProblems()).toHaveLength(4);
    expect(getProblems().every(problem => problem.code === MU_DATA_TYPE_MISMATCH)).toBe(true);
  });

  it('reports unknown fields and missing MUs, deduplicating before the reporter', () => {
    const target = store();
    target.initialize(7, config());
    const notification = vi.fn();
    const unsubscribe = subscribeProblems(notification);
    try {
      expect(target.setField(7, 'Absent', 0, 'writer')).toBe(false);
      expect(target.set(8, 'Count', 0, 'writer')).toBe(false);
      expect(target.set(7, 'Count', 0.5, 'writer')).toBe(false);
      const initial = getProblems();
      for (let i = 0; i < 1000; i++) {
        target.setField(7, 'Absent', 0, 'writer');
        target.set(8, 'Count', 0, 'writer');
        target.set(7, 'Count', 0.5, 'writer');
      }
      expect(notification).toHaveBeenCalledTimes(3);
      expect(getProblems()).toBe(initial);
      expect(initial.map(problem => problem.code).sort()).toEqual([MU_DATA_TYPE_MISMATCH, MU_DATA_UNKNOWN_FIELD, MU_DATA_UNKNOWN_FIELD].sort());
      expect(initial.every(problem => problem.detail.includes('writer'))).toBe(true);
      expect(target.get(7, 'Absent')).toBeUndefined();
      expect(target.get(8, 'Count')).toBeUndefined();
    } finally { unsubscribe(); }
  });

  it('notifies actual changes with writer identity and supports safe unsubscription during delivery', () => {
    const target = store();
    target.initialize(1, config());
    const changed = vi.fn();
    const unsubscribe = target.onChange(changed);
    expect(target.set(1, 'Count', 2, 'writer-a')).toBe(true);
    target.set(1, 'Count', 2, 'writer-b');
    expect(changed).toHaveBeenCalledExactlyOnceWith(1, 'Count', 2, 'writer-a');
    unsubscribe();
    unsubscribe();
    target.set(1, 'Count', 3, 'writer-a');
    expect(changed).toHaveBeenCalledTimes(1);
    const calls: string[] = [];
    let removeSecond = () => {};
    target.onChange(() => { calls.push('first'); removeSecond(); });
    removeSecond = target.onChange(() => calls.push('second'));
    target.set(1, 'Count', 4, 'writer');
    expect(calls).toEqual(['first']);
  });

  it('delete and clear remove values, metadata and diagnostic caches; reset keeps subscriptions', () => {
    const target = store();
    target.initialize(1, config());
    target.initialize(2, config());
    target.set(1, 'Count', 1.5, 'writer');
    target.setField(9, 'Missing', 0, 'writer');
    target.delete(1);
    target.delete(9);
    target.delete(9);
    expect(target.size).toBe(1);
    expect(target.get(1, 'Count')).toBeUndefined();
    expect(target.fields(1)).toHaveLength(0);
    expect(target.fields(1)).toBe(target.fields(99));
    expect(getProblems()).toHaveLength(0);
    const changed = vi.fn();
    target.onChange(changed);
    target.clear();
    target.clear();
    expect(target.size).toBe(0);
    target.initialize(1, config());
    target.set(1, 'Count', 5, 'writer');
    expect(changed).toHaveBeenCalledExactlyOnceWith(1, 'Count', 5, 'writer');
  });

  it('refuses invalid start values with a problem and leaves no stale entry', () => {
    const target = store();
    target.initialize(1, config());
    expect(target.initialize(1, { Fields: [field('Count', 'Int', 1.5)] })).toBe(false);
    expect(target.size).toBe(0);
    expect(target.get(1, 'Count')).toBeUndefined();
    expect(getProblems()[0].code).toBe(MU_DATA_TYPE_MISMATCH);
    expect(target.initialize(2, { Fields: [field('Bad name')] })).toBe(false);
    expect(getProblems().map(problem => problem.code)).toContain(MU_DATA_INVALID_FIELDS);
    target.clear();
    expect(getProblems()).toHaveLength(0);
  });
});

describe('MU data logical lifecycle hooks', () => {
  it('uses the supplied template node for clones and instances, and the node itself for preplaced MUs', () => {
    const target = store();
    const template = new Object3D();
    const preplaced = logicalMU(3);
    const templates = new Map([[template, config()], [preplaced.node, { Fields: [field('Code', 'Text', 'preplaced')] }]]);
    const resolve = vi.fn((node: Object3D) => templates.get(node));
    install(target, resolve);
    const clone = logicalMU(1);
    const instanced = logicalMU(2, template, true);
    emitLogicalSpawn(scope, clone, template);
    emitLogicalSpawn(scope, instanced, template);
    emitLogicalSpawn(scope, preplaced, preplaced.node);
    expect(resolve.mock.calls.map(call => call[0])).toEqual([template, template, preplaced.node]);
    target.set(1, 'Code', 'changed', 'writer');
    expect(target.get(2, 'Code')).toBe('initial');
    expect(target.get(3, 'Code')).toBe('preplaced');
    emitLogicalConsume(scope, clone);
    expect(target.get(1, 'Code')).toBeUndefined();
    emitSimReset(scope);
    expect(target.size).toBe(0);
    emitLogicalSpawn(scope, preplaced, preplaced.node);
    expect(target.get(3, 'Code')).toBe('preplaced');
    emitLogicalSpawn(scope, logicalMU(4), new Object3D());
    expect(target.size).toBe(1);
  });

  it('retains values across a new visual with the same engine id; logical consume removes them', () => {
    const target = store();
    install(target, () => config());
    const mu = logicalMU(1, new Object3D(), true);
    emitLogicalSpawn(scope, mu, mu.node);
    target.set(1, 'Code', 'tracked', 'writer');
    // Promotion replaces the visual and preserves id, without a logical spawn/consume.
    const promoted = logicalMU(mu.id, new Object3D());
    expect(target.get(promoted.id, 'Code')).toBe('tracked');
    emitLogicalConsume(scope, promoted);
    expect(target.size).toBe(0);
  });

  it('has no store or diagnostic-cache growth over 10,000 spawn/consume cycles', () => {
    const target = store();
    const template = config();
    const mu = logicalMU(0);
    install(target, () => template);
    for (let id = 1; id <= 10_000; id++) {
      const next = { ...mu, id };
      emitLogicalSpawn(scope, next, mu.node);
      const spawnedSize = target.size;
      if (spawnedSize !== 1 || target.get(id, 'Count') !== 1) throw new Error(`Missing spawn ${id}`);
      target.set(id, 'Count', id, 'writer');
      // Exercise cold diagnostics too: their deduplication state must leave with the MU.
      target.set(id, 'Count', 0.5, 'writer');
      emitLogicalConsume(scope, next);
      if (target.size !== 0) throw new Error(`Leaked MU ${id}`);
    }
    expect(target.size).toBe(0);
    expect(getProblems()).toHaveLength(0);
    const internal = target as unknown as { entries: Map<number, unknown>; missingProblems: Map<number, unknown> };
    expect(internal.entries.size + internal.missingProblems.size).toBe(0);
  });

  it('keeps transport reset before the existing preplaced reinitialization', () => {
    const source = readFileSync(new URL('../src/core/engine/rv-transport-manager.ts', import.meta.url), 'utf8');
    const reset = source.slice(source.indexOf('  reset(disposeSources = false, seen = new Set<unknown>())'));
    const clear = reset.indexOf('emitSimReset(this.muLifecycleScope);');
    const preplaced = reset.indexOf('emitLogicalSpawn(this.muLifecycleScope, mu, mu.node)');
    expect(clear).toBeGreaterThan(0);
    expect(preplaced).toBeGreaterThan(clear);
    expect(reset.slice(clear, preplaced)).toContain('if (!disposeSources)');
  });
});

describe('MUData schema and component loading', () => {
  it('loads Fields and the complete struct descriptors, including Default.typeFrom', () => {
    expect(loadSchemaFromSpec('MUData')).toEqual({
      Data: { type: 'string', default: '{}' },
      LabelPaths: { type: 'json', default: [] }, Fields: { type: 'json', default: [] },
    });
    expect(getSchemaDefaults('MUData')).toEqual({ Data: '{}', LabelPaths: [], Fields: [] });
    expect(getRawOdtDef('MUData')?.properties?.Fields).toMatchObject({ maxItems: 32 });
    const items = getStructItemFields('MUData', 'Fields')!;
    expect(Object.keys(items)).toEqual(['Name', 'Type', 'Default', 'ShowOnLabel']);
    expect(items.Name).toMatchObject({ type: 'string', default: 'Field1' });
    expect(items.Type).toEqual({ type: 'enum', enumMap: { Text: 'Text', Int: 'Int', Float: 'Float', Bool: 'Bool' }, default: 'Text' });
    // Nullable comes from the schema type array containing "null" (plan-2407).
    expect(items.Default).toEqual({ type: 'json', typeFrom: 'Type', default: null, nullable: true });
    expect(items.ShowOnLabel).toEqual({ type: 'boolean', default: true });
    expect(getStructItemFields('MUData_2', 'Fields')).toEqual(items);
  });

  it('reads and copies rv_extras.MUData through applySchema, leaving authored extras unchanged', () => {
    const context = { registry: {} } as ComponentContext;
    const fields = config().Fields;
    const loaded = component(context, fields);
    expect(loaded.Fields).toEqual(fields);
    expect(loaded.Fields).not.toBe(fields);
    expect(loaded.node.userData.realvirtual.MUData.Fields).toBe(fields);
    expect(getProblems()).toHaveLength(0);
  });

  it('reports invalid loaded defaults without rewriting the authored value', () => {
    const loaded = component({ registry: {} } as ComponentContext, [field('Count', 'Int', 1.9)]);
    expect(loaded.Fields[0].Default).toBe(1.9);
    expect(getProblems()[0].code).toBe(MU_DATA_TYPE_MISMATCH);
    loaded.Fields[0].Default = 2;
    loaded.reapplyConfig();
    expect(getProblems()).toHaveLength(0);
  });

  it('detects same-name/different-type templates at load and clears the conflict on edit or disposal', () => {
    const context = { registry: {} } as ComponentContext;
    component(context, [field('Code', 'Int')]);
    component(context, [field('Code', 'Int')]);
    expect(getProblems()).toHaveLength(0);
    const conflicting = component(context, [field('Code', 'Text')]);
    expect(getProblems()).toHaveLength(1);
    expect(getProblems()[0].code).toBe(MU_DATA_FIELD_TYPE_CONFLICT);
    conflicting.reapplyConfig();
    expect(getProblems()).toHaveLength(1);
    conflicting.Fields = [field('Code', 'Int')];
    conflicting.reapplyConfig();
    expect(getProblems()).toHaveLength(0);
    conflicting.Fields = [field('Code', 'Bool')];
    conflicting.reapplyConfig();
    expect(getProblems()).toHaveLength(1);
    conflicting.dispose();
    expect(getProblems()).toHaveLength(0);
  });

  it('scopes conflicts to registry identity, allowing independent engines', () => {
    component({ registry: {} } as ComponentContext, [field('Code', 'Int')]);
    component({ registry: {} } as ComponentContext, [field('Code', 'Text')]);
    expect(getProblems()).toHaveLength(0);
  });
});

/** Like the existing ribbon allocation test, count constructors and copying APIs.
 * Literals bypass these APIs, so the AST guard below independently excludes them.
 */
function countAllocations(body: () => void): number {
  let count = 0;
  const restore: (() => void)[] = [];
  const globals = globalThis as unknown as Record<string, unknown>;
  for (const name of ['Array', 'Map', 'Set', 'Float64Array', 'Int32Array']) {
    const original = globals[name] as new (...args: unknown[]) => unknown;
    globals[name] = new Proxy(original, { construct(target, args, newTarget) { count++; return Reflect.construct(target, args, newTarget) as object; } });
    restore.push(() => { globals[name] = original; });
  }
  const patch = (owner: object, name: string) => {
    const object = owner as Record<string, (...args: unknown[]) => unknown>;
    const original = object[name];
    object[name] = function (this: unknown, ...args: unknown[]) { count++; return original.apply(this, args); };
    restore.push(() => { object[name] = original; });
  };
  for (const name of ['slice', 'map', 'filter', 'concat', 'flat', 'flatMap']) patch(Array.prototype, name);
  for (const name of ['entries', 'keys', 'values', 'assign', 'create', 'fromEntries']) patch(Object, name);
  patch(Array, 'from');
  patch(Array, 'of');
  try { body(); return count; }
  finally { for (let i = restore.length - 1; i >= 0; i--) restore[i](); }
}

describe('MU data get/set allocation guard', () => {
  it('the counter detects deliberate constructor and copy allocations', () => {
    expect(countAllocations(() => { new Map(); [1].slice(); Object.entries({ a: 1 }); })).toBe(3);
  });

  it('allocates zero instrumented objects in 10,000 normal reads and changed writes with a listener', () => {
    const target = store();
    target.initialize(1, config());
    let notifications = 0;
    let last = 0;
    const unsubscribe = target.onChange((_id, name, value) => {
      notifications++;
      if (name === 'Count') last = value as number;
    });
    // Warm validation, listener dispatch and diagnostics before measurement.
    target.set(1, 'Count', 0, 'writer');
    target.set(1, 'Count', 0.5, 'writer');
    target.setField(1, 'Missing', 0, 'writer');
    const metadata = target.fields(1);
    const allocations = countAllocations(() => {
      for (let i = 1; i <= 10_000; i++) {
        target.set(1, 'Count', i, 'writer');
        target.get(1, 'Count');
        target.set(1, 'Count', i, 'writer'); // successful no-op
        target.set(1, 'Weight', i + 0.25, 'writer');
        target.get(1, 'Weight');
        target.set(1, 'OK', (i & 1) === 1, 'writer');
        target.get(1, 'OK');
        target.set(1, 'Code', (i & 1) === 1 ? 'odd' : 'even', 'writer');
        target.get(1, 'Code');
        target.fields(1);
        target.set(1, 'Count', 0.5, 'writer');
        target.setField(1, 'Missing', 0, 'writer');
      }
    });
    expect(allocations).toBe(0);
    expect(last).toBe(10_000);
    expect(notifications).toBe(40_001);
    expect(target.fields(1)).toBe(metadata);
    unsubscribe();
  });

  it('excludes allocations that constructor counters cannot see in the normal get/set/validation bodies', () => {
    const source = ts.createSourceFile('rv-mu-data.ts', readFileSync(new URL('../src/core/engine/rv-mu-data.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
    const rules = ts.createSourceFile('rv-mu-data-types.ts', readFileSync(new URL('../src/core/engine/rv-mu-data-types.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
    const bodies: ts.Node[] = [];
    for (const statement of [...source.statements, ...rules.statements]) {
      if (ts.isFunctionDeclaration(statement) && statement.name?.text === 'isMUDataValue') bodies.push(statement.body!);
      if (ts.isClassDeclaration(statement) && statement.name?.text === 'MUDataStore') {
        for (const member of statement.members) {
          if (ts.isMethodDeclaration(member) && ['get', 'set', 'fields'].includes(member.name.getText(source))) bodies.push(member.body!);
        }
      }
    }
    expect(bodies).toHaveLength(4);
    const allocatingSyntax = (root: ts.Node): string[] => {
      const found: string[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isObjectLiteralExpression(node) || ts.isArrayLiteralExpression(node) || ts.isNewExpression(node)
          || ts.isTemplateExpression(node) || ts.isSpreadElement(node) || ts.isArrowFunction(node)
          || ts.isFunctionExpression(node)) found.push(node.getText());
        ts.forEachChild(node, visit);
      };
      visit(root);
      return found;
    };
    for (const body of bodies) expect(allocatingSyntax(body)).toEqual([]);
    const control = ts.createSourceFile('control.ts', 'const value = [{ x: 1 }];', ts.ScriptTarget.Latest, true);
    expect(allocatingSyntax(control)).toHaveLength(2);
  });
});
