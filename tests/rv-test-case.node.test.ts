// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { loadTestCase } from '../src/core/testing/rv-test-case';

const minimal = { name: 'case', timeoutSec: 60, steps: [{ do: 'sim.play' }] };
const example = {
  $schema: 'https://realvirtual.io/schema/v1/rv-test.json',
  name: 'E-Stop stops the conveyor', document: 'DemoCell', timeoutSec: 60,
  steps: [
    { do: 'test.fault.set', args: { target: 'Cell/Conveyor1/SensorEnd', type: 'StuckTrue' } },
    { wait: { signal: 'ConveyorRunning', op: '==', value: true }, timeoutSec: 10 },
    { do: 'operatorPanel.press', args: { button: 'E-Stop', position: 'pressed' } },
    { wait: { simSeconds: 2 } },
    { check: { signal: 'MotorOn', op: '==', value: false }, note: 'motor must be off' },
    { check: { query: 'problems.list', expect: { count: 0 } } },
  ],
};
function errors(input: unknown) {
  const result = loadTestCase(input);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error('Expected invalid input');
  return result.errors;
}
function stepErrors(step: unknown) { return errors({ ...minimal, steps: [step] }); }

describe('strict test case loader', () => {
  it('loads the full plan example without command policy or execution', () => {
    const result = loadTestCase(JSON.stringify(example));
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected valid example');
    expect(result.testCase).toEqual({
      name: example.name, document: example.document, timeoutSec: 60,
      steps: example.steps.map(step => ({ ...step, kind: Object.keys(step)[0] })),
    });
    expect(result.testCase).not.toHaveProperty('$schema');
    expect(example.steps[0]).not.toHaveProperty('kind');
  });
  it('loads the minimal case', () => {
    expect(loadTestCase(minimal)).toEqual({ ok: true, testCase: {
      ...minimal, steps: [{ kind: 'do', do: 'sim.play' }],
    } });
  });
  it.each([
    { do: 'unknown.command', args: { arbitrary: { loop: [1, null] } } },
    { wait: { signal: 's', value: true } },
    { wait: { simSeconds: 0.01 } },
    { check: { signal: 's', value: 2 } },
    { check: { query: 'q' } },
    { check: { query: 'q', args: { arbitrary: true }, path: 'nested.count', op: '>=', value: 1 } },
    { check: { query: 'q', value: 'ready', expect: { nested: { unknown: null } } } },
    { macro: 'setup' },
    { macro: '', note: '', timeoutSec: 0.1 },
  ])('accepts each step form: %j', step => {
    expect(loadTestCase({ ...minimal, steps: [step] }).ok).toBe(true);
  });
  it.each(['==', '!=', '>', '>=', '<', '<='])('accepts operator %s', op => {
    for (const key of ['wait', 'check']) {
      expect(loadTestCase({ ...minimal, steps: [{ [key]: { signal: 's', op, value: 1 } }] }).ok).toBe(true);
    }
  });
  it('rejects unknown fields at every closed object level', () => {
    expect(errors({ ...minimal, loop: [] })).toContainEqual(expect.objectContaining({ code: 'unknown-field', path: '/loop' }));
    for (const [step, path] of [
      [{ do: 'q', if: true }, '/steps/0/if'],
      [{ wait: { signal: 's', value: true, extra: 1 } }, '/steps/0/wait/extra'],
      [{ wait: { simSeconds: 1, extra: 1 } }, '/steps/0/wait/extra'],
      [{ check: { signal: 's', value: true, extra: 1 } }, '/steps/0/check/extra'],
      [{ check: { query: 'q', extra: 1 } }, '/steps/0/check/extra'],
      [{ macro: 'm', args: {} }, '/steps/0/args'],
    ] as const) {
      expect(stepErrors(step)).toContainEqual(expect.objectContaining({ code: 'unknown-field', path, stepIndex: 0 }));
    }
    expect(errors({ ...minimal, 'a/b~c': 1 })[0].path).toBe('/a~1b~0c');
  });
  it.each([null, false, 12, [], 'null', '[]'])('rejects non-object input %j', input => {
    expect(errors(input)).toEqual([{ code: 'wrong-type', message: 'Expected a test case object.', path: '' }]);
  });
  it('returns a single named JSON parse error', () => {
    expect(errors('{broken')).toEqual([{ code: 'json-parse', message: 'Invalid JSON.', path: '' }]);
  });
  it('requires all root fields and nonempty steps', () => {
    expect(errors({}).map(e => e.path)).toEqual(['/name', '/timeoutSec', '/steps']);
    expect(errors({ ...minimal, steps: [] })).toContainEqual(expect.objectContaining({ code: 'empty-steps', path: '/steps' }));
  });
  it.each([
    { name: 1 }, { name: '' }, { document: null }, { $schema: 3 }, { steps: {} },
  ])('rejects invalid root fields %j', patch => { expect(errors({ ...minimal, ...patch }).length).toBeGreaterThan(0); });
  it.each([
    [null, 'wrong-type'], [{}, 'step-needs-exactly-one-of'],
    [{ do: 'q', macro: 'm' }, 'step-needs-exactly-one-of'],
    [{ do: '' }, 'bad-value'], [{ do: null }, 'wrong-type'],
    [{ do: 1 }, 'wrong-type'], [{ do: 'q', args: [] }, 'wrong-type'],
    [{ macro: 3 }, 'wrong-type'], [{ do: 'q', note: 3 }, 'wrong-type'],
    [{ wait: null }, 'wrong-type'], [{ wait: [] }, 'wrong-type'],
    [{ wait: {} }, 'bad-value'], [{ wait: { signal: 's' } }, 'missing-field'],
    [{ wait: { signal: 1, value: true } }, 'wrong-type'],
    [{ wait: { signal: 's', value: 'true' } }, 'bad-value'],
    [{ wait: { signal: 's', value: null } }, 'bad-value'],
    [{ wait: { signal: 's', value: true, simSeconds: 1 } }, 'bad-value'],
    [{ check: false }, 'wrong-type'], [{ check: {} }, 'bad-value'],
    [{ check: { signal: 's' } }, 'missing-field'],
    [{ check: { signal: 's', value: 'yes' } }, 'bad-value'],
    [{ check: { query: '' } }, 'bad-value'], [{ check: { query: null } }, 'wrong-type'],
    [{ check: { query: 'q', signal: 's', value: true } }, 'bad-value'],
    [{ check: { query: 'q', args: [] } }, 'wrong-type'],
    [{ check: { query: 'q', expect: [] } }, 'wrong-type'],
    [{ check: { query: 'q', path: 1 } }, 'wrong-type'],
    [{ check: { query: 'q', value: {} } }, 'bad-value'],
    [{ wait: { signal: 's', op: '=', value: 1 } }, 'bad-op'],
    [{ check: { query: 'q', op: null } }, 'bad-op'],
  ])('rejects malformed step %j', (step, code) => {
    expect(stepErrors(step)).toContainEqual(expect.objectContaining({ code, stepIndex: 0 }));
  });
  it.each([0, -1, NaN, Infinity, -Infinity, '2', null, true])('rejects invalid time %j', value => {
    expect(errors({ ...minimal, timeoutSec: value })).toContainEqual(expect.objectContaining({ code: 'bad-time', path: '/timeoutSec' }));
    expect(stepErrors({ wait: { simSeconds: value }, timeoutSec: value }).filter(e => e.code === 'bad-time')).toHaveLength(2);
  });
  it('collects independent errors with their step index and pointer', () => {
    const result = errors({ ...minimal, name: '', unexpected: true, steps: [
      { do: '', args: [], note: 3 },
      { wait: { signal: 's', op: 'bad', value: 'bad', extra: true }, timeoutSec: 0 },
    ] });
    expect(result).toHaveLength(9);
    expect(result.filter(e => e.stepIndex === undefined)).toHaveLength(2);
    expect(result.filter(e => e.stepIndex === 0)).toHaveLength(3);
    expect(result.filter(e => e.stepIndex === 1)).toHaveLength(4);
    expect(result.every(e => typeof e.path === 'string' && e.message.length > 0)).toBe(true);
    expect(result).toContainEqual(expect.objectContaining({ code: 'bad-op', stepIndex: 1, path: '/steps/1/wait/op' }));
  });
});

describe('published test case schema structure', () => {
  const schema = JSON.parse(readFileSync(new URL('../schema/v1/rv-test.json', import.meta.url), 'utf8'));
  it('declares draft 2020-12, identity and root requirements', () => {
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.$id).toBe('https://realvirtual.io/schema/v1/rv-test.json');
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['name', 'timeoutSec', 'steps']);
    expect(schema.properties.name.minLength).toBe(1);
    expect(schema.properties.timeoutSec.exclusiveMinimum).toBe(0);
    expect(schema.properties.steps.minItems).toBe(1);
  });
  it('closes every step and condition form and preserves free-form payloads', () => {
    const forms = schema.properties.steps.items.oneOf;
    expect(forms).toHaveLength(4);
    for (const [index, key] of ['do', 'wait', 'check', 'macro'].entries()) {
      expect(forms[index].additionalProperties).toBe(false);
      expect(forms[index].required).toEqual([key]);
      expect(forms[index].properties.timeoutSec).toEqual({ type: 'number', exclusiveMinimum: 0 });
      expect(forms[index].properties.note).toEqual({ type: 'string' });
    }
    expect(forms[0].properties.do.minLength).toBe(1);
    expect(forms[0].properties.args).toEqual({ type: 'object' });
    const waits = forms[1].properties.wait.oneOf;
    const checks = forms[2].properties.check.oneOf;
    for (const condition of [...waits, ...checks]) expect(condition.additionalProperties).toBe(false);
    expect(waits[0].required).toEqual(['signal', 'value']);
    expect(waits[1].required).toEqual(['simSeconds']);
    expect(waits[1].properties.simSeconds.exclusiveMinimum).toBe(0);
    expect(checks[0].required).toEqual(['signal', 'value']);
    expect(checks[1].required).toEqual(['query']);
    expect(checks[1].properties.expect).toEqual({ type: 'object' });
    expect(checks[1].properties.args).toEqual({ type: 'object' });
    for (const condition of [waits[0], ...checks]) {
      expect(condition.properties.op.enum).toEqual(['==', '!=', '>', '>=', '<', '<=']);
    }
    expect(waits[0].properties.value.type).toEqual(['boolean', 'number']);
    expect(checks[1].properties.value.type).toEqual(['boolean', 'number', 'string']);
  });
});
