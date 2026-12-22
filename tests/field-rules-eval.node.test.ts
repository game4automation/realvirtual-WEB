// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Condition, Rule } from '../src/core/engine/rv-field-rule-types';
import {
  conditionFields, evalCondition, evalRules, findingsForField, ruleDependencies, validateUiMeta,
} from '../src/core/engine/rv-field-rules';
import { eagerGraphPaths, REPO_ROOT } from './helpers/static-import-graph';

const reader = (data: Record<string, unknown>) => (field: string): unknown => data[field];
const tube: Rule = {
  id: 'tube-wall', rule: 'lessThan', left: 'WallThickness', right: { mul: ['Diameter', 0.5] },
  when: { field: 'Shape', eq: 'Tube' }, severity: 'error',
  message: 'WallThickness must be less than half Diameter.',
};
const budget: Rule = {
  id: 'budget', rule: 'lessOrEqual', left: 'MaxWaitSec', right: 'MaxIdleSec',
  severity: 'warning', message: 'MaxWaitSec must not exceed MaxIdleSec.',
};
const known = new Set(['A', 'B', 'C', 'Shape', 'WallThickness', 'Diameter', 'MaxWaitSec', 'MaxIdleSec']);
const validate = (conditions: Record<string, unknown> = {}, rules: unknown = []) => validateUiMeta(
  'Example', conditions as Record<string, { visibleWhen?: Condition }>, rules as Rule[], known,
);

describe('field rule conditions', () => {
  it.each<[Condition, boolean]>([
    [{ field: 'A', eq: 1 }, true], [{ field: 'A', eq: '1' }, false],
    [{ field: 'A', ne: 2 }, true], [{ field: 'A', ne: 1 }, false],
    [{ field: 'A', in: [null, '1', 1] }, true], [{ field: 'A', in: [] }, false],
    [{ all: [] }, true], [{ any: [] }, false],
    [{ all: [{ field: 'A', eq: 1 }, { not: { field: 'B', eq: true } }] }, true],
    [{ any: [{ field: 'A', eq: 2 }, { field: 'B', eq: null }] }, true],
    [{ field: 'B', eq: null }, true], [{ field: 'B', ne: null }, false],
  ])('evaluates %j as %s', (cond, result) => {
    expect(evalCondition(cond, reader({ A: 1, B: null }))).toBe(result);
  });

  it('missing leaves are false for every operator, and not reverses false', () => {
    for (const cond of [{ field: 'A', eq: null }, { field: 'A', ne: null }, { field: 'A', in: [null] }] satisfies Condition[]) {
      expect(evalCondition(cond, reader({}))).toBe(false);
      expect(evalCondition({ not: cond }, reader({}))).toBe(true);
    }
  });

  it('lets the caller supply defaults without replacing a real null', () => {
    const values: Record<string, unknown> = { B: null };
    const defaults: Record<string, unknown> = { A: 7, B: 8 };
    const read = (field: string) => values[field] === undefined ? defaults[field] : values[field];
    expect(evalCondition({ field: 'A', eq: 7 }, read)).toBe(true);
    expect(evalCondition({ field: 'B', eq: null }, read)).toBe(true);
    expect(evalCondition({ field: 'A', eq: 7 }, reader(values))).toBe(false);
  });
});

describe('field rules', () => {
  it('evaluates Tube only when active, including its strict boundary', () => {
    expect(evalRules([tube], reader({ Shape: 'Box', Diameter: 10, WallThickness: 8 }))).toEqual([]);
    expect(evalRules([tube], reader({ Shape: 'Tube', Diameter: 10, WallThickness: 4 }))).toEqual([]);
    expect(evalRules([tube], reader({ Shape: 'Tube', Diameter: 10, WallThickness: 5 }))).toEqual([{
      id: tube.id, severity: 'error', message: tube.message, left: 'WallThickness',
      fields: ['WallThickness', 'Diameter', 'Shape'],
    }]);
  });

  it.each([
    ['lessThan', 1, 2, true], ['lessThan', 2, 2, false],
    ['lessOrEqual', 2, 2, true], ['lessOrEqual', 3, 2, false],
    ['greaterThan', 3, 2, true], ['greaterThan', 2, 2, false],
    ['greaterOrEqual', 2, 2, true], ['greaterOrEqual', 1, 2, false],
    ['notEqual', 1, 2, true], ['notEqual', 2, 2, false],
  ] as const)('evaluates %s(%s, %s)', (rule, left, right, satisfied) => {
    expect(evalRules([{ ...budget, rule, left, right }], reader({}))).toHaveLength(satisfied ? 0 : 1);
  });

  it('evaluates nested add/mul and omits left when it is an expression', () => {
    const rule: Rule = { ...budget, left: { add: [1, { mul: ['A', { add: [2, 3] }] }] }, right: 10 };
    expect(evalRules([rule], reader({ A: 1 }))).toEqual([]);
    expect(evalRules([rule], reader({ A: 2 }))[0]).not.toHaveProperty('left');
  });

  it.each([undefined, null, '3', false, NaN, Infinity, -Infinity])('treats unavailable operand %s as satisfied', value => {
    expect(evalRules([budget], reader({ MaxWaitSec: value, MaxIdleSec: 1 }))).toEqual([]);
    expect(evalRules([budget], reader({ MaxWaitSec: 2, MaxIdleSec: value }))).toEqual([]);
  });

  it('treats overflowing arithmetic and non-finite literals as unavailable', () => {
    expect(evalRules([{ ...budget, left: { mul: [Number.MAX_VALUE, 2] }, right: 1 }], reader({}))).toEqual([]);
    expect(evalRules([{ ...budget, left: NaN, right: 1 }], reader({}))).toEqual([]);
  });

  it('preserves warning severity using effective inherited budget values supplied by the caller', () => {
    expect(evalRules([budget], reader({ MaxWaitSec: 120, MaxIdleSec: 120 }))).toEqual([]);
    const findings = evalRules([budget], reader({ MaxWaitSec: 200, MaxIdleSec: 120 }));
    expect(findings[0].severity).toBe('warning');
    expect(findingsForField(findings, 'MaxIdleSec')).toEqual(findings);
    expect(findingsForField(findings, 'Shape')).toEqual([]);
  });

  it('anySet accepts zero and false, while missing, null and empty string are unset', () => {
    const rule: Rule = { id: 'required', rule: 'anySet', fields: ['A', 'B'], message: 'Set a value.', severity: 'error' };
    for (const value of [undefined, null, '']) expect(evalRules([rule], reader({ A: value }))).toHaveLength(1);
    for (const value of [0, false, ' ', 'secret']) expect(evalRules([rule], reader({ B: value }))).toEqual([]);
    expect(evalRules([{ ...rule, when: { field: 'C', eq: true } }], reader({}))).toEqual([]);
  });

  it('collects dependencies in traversal order, deduplicated including when', () => {
    const when: Condition = { all: [{ field: 'C', eq: true }, { not: { any: [{ field: 'A', ne: 0 }, { field: 'C', in: [] }] } }] };
    expect(conditionFields(when)).toEqual(['C', 'A']);
    expect(ruleDependencies({ ...budget, left: { mul: ['A', 'B'] }, right: { add: ['A', 2] }, when })).toEqual(['A', 'B', 'C']);
    expect(ruleDependencies({ id: 'set', rule: 'anySet', fields: ['B', 'B'], when, severity: 'error', message: 'Required.' })).toEqual(['B', 'C', 'A']);
    const findings = evalRules([tube], reader({ Shape: 'Tube', Diameter: 10, WallThickness: 5 }));
    expect(findingsForField(findings, 'Shape')).toEqual(findings);
  });
});

describe('UI metadata grammar validation', () => {
  it('accepts the whole grammar, acyclic visibility and known example rules', () => {
    expect(validate({
      A: { visibleWhen: { all: [{ field: 'B', ne: null }, { not: { any: [{ field: 'C', in: [1, true, null, 'x'] }] } }] }, unsetValue: 0 },
      B: { visibleWhen: { any: [] } }, C: { visibleWhen: { all: [] } },
    }, [tube, budget, { ...budget, id: 'nested', left: { add: [1, { mul: ['A', 2] }] } },
      { id: 'set', rule: 'anySet', fields: ['A'], message: 'Required.', severity: 'error' }])).toEqual([]);
    expect(validateUiMeta('Empty', {}, undefined, known)).toEqual([]);
  });

  it.each([
    null, {}, { field: 'A' }, { field: 'A', gt: 2 }, { field: 'A', eq: 1, ne: 2 },
    { field: 'A', eq: {} }, { field: 'A', in: [undefined] }, { field: 'A', in: 1 },
    { field: 'A', eq: NaN }, { all: {} }, { any: null }, { not: null },
    { all: [], any: [] }, { all: [], extra: 1 }, { field: 'Missing', eq: 1 },
    { field: 'A.child', eq: 1 }, { field: 'A[0]', eq: 1 }, { field: 1, eq: 1 },
  ])('rejects malformed condition %j without throwing', visibleWhen => {
    expect(validate({ B: { visibleWhen } }).length).toBeGreaterThan(0);
  });

  it('rejects unknown metadata fields, invalid sentinels, self reference and indirect cycles', () => {
    for (const meta of [
      { Missing: {} }, { 'A.child': {} }, { A: null }, { A: { unsetValue: {} } },
      { A: { visibleWhen: { field: 'A', eq: 1 } } },
      { A: { visibleWhen: { field: 'B', eq: 1 } }, B: { visibleWhen: { not: { field: 'C', eq: 1 } } }, C: { visibleWhen: { field: 'A', eq: 1 } } },
    ]) expect(validate(meta).length).toBeGreaterThan(0);
  });

  it.each([
    null, {}, { ...budget, rule: 'unknown' }, { ...budget, id: '' }, { ...budget, id: 1 },
    { ...budget, severity: 'info' }, { ...budget, message: '  ' }, { ...budget, message: null },
    { ...budget, left: undefined }, { ...budget, left: null }, { ...budget, right: true },
    { ...budget, left: 'Missing' }, { ...budget, left: 'A.x' }, { ...budget, right: 'A[0]' },
    { ...budget, left: Infinity }, { ...budget, left: {} }, { ...budget, left: { div: [1, 2] } },
    { ...budget, left: { add: [1] } }, { ...budget, left: { mul: [1, 2, 3] } },
    { ...budget, left: { add: [1, 2], mul: [1, 2] } },
    { ...budget, right: { mul: [1, { add: [null, 2] }] } },
    { ...budget, when: { field: 'Missing', eq: 1 } }, { ...budget, extra: true },
    { id: 'set', rule: 'anySet', message: 'Required.', severity: 'error' },
    { id: 'set', rule: 'anySet', fields: 'A', message: 'Required.', severity: 'error' },
    { id: 'set', rule: 'anySet', fields: ['Missing'], message: 'Required.', severity: 'error' },
  ])('rejects malformed rule %j', rule => {
    expect(validate({}, [rule]).length).toBeGreaterThan(0);
  });

  it('rejects duplicate ids and non-array rules with contextual messages', () => {
    expect(validate({}, [budget, budget]).join('\n')).toContain('Duplicate rule id');
    expect(validate({}, {}).join('\n')).toContain('Example.rules');
  });
});

it('keeps the evaluator outside every startup import graph', () => {
  for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
    expect(eagerGraphPaths(resolve(REPO_ROOT, entry)).some(path => path.endsWith('/rv-field-rules.ts')), entry).toBe(false);
  }
});
