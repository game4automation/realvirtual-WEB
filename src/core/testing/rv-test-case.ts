// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Strict test-file boundary (plan-2398). Command policy belongs to the later runner. */
type Op = '==' | '!=' | '>' | '>=' | '<' | '<=';
type SignalCondition = { signal: string; op?: Op; value: boolean | number };
type QueryCondition = {
  query: string; args?: Record<string, unknown>; path?: string; op?: Op;
  value?: boolean | number | string; expect?: Record<string, unknown>;
};
type StepOptions = { timeoutSec?: number; note?: string };
export type TestStep = StepOptions & (
  | { kind: 'do'; do: string; args?: Record<string, unknown> }
  | { kind: 'wait'; wait: SignalCondition | { simSeconds: number } }
  | { kind: 'check'; check: SignalCondition | QueryCondition }
  | { kind: 'macro'; macro: string }
);
export interface TestCase {
  name: string;
  document?: string;
  timeoutSec: number;
  steps: TestStep[];
}
export interface TestCaseError {
  code: string;
  message: string;
  stepIndex?: number;
  /** JSON Pointer; the empty string denotes the file root. */
  path: string;
}
const OPS: readonly string[] = ['==', '!=', '>', '>=', '<', '<='];
const KINDS = ['do', 'wait', 'check', 'macro'] as const;
const has = (o: Record<string, unknown>, key: string): boolean => Object.prototype.hasOwnProperty.call(o, key);
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const pointer = (path: string, key: string): string => `${path}/${key.replace(/~/g, '~0').replace(/\//g, '~1')}`;

export function loadTestCase(input: unknown):
  { ok: true; testCase: TestCase } | { ok: false; errors: TestCaseError[] } {
  const errors: TestCaseError[] = [];
  if (typeof input === 'string') {
    try { input = JSON.parse(input); }
    catch { return { ok: false, errors: [{ code: 'json-parse', message: 'Invalid JSON.', path: '' }] }; }
  }
  function error(code: string, path: string, message: string, stepIndex?: number): void {
    errors.push({ code, path, message, ...(stepIndex === undefined ? {} : { stepIndex }) });
  }
  function fields(o: Record<string, unknown>, allowed: string[], required: string[], path: string, index?: number): void {
    for (const key of Object.keys(o)) {
      if (!allowed.includes(key)) error('unknown-field', pointer(path, key), 'Unknown field.', index);
    }
    for (const key of required) {
      if (!has(o, key)) error('missing-field', pointer(path, key), 'Required field is missing.', index);
    }
  }
  function text(o: Record<string, unknown>, key: string, path: string, index?: number, nonempty = false): void {
    if (!has(o, key)) return;
    const value = o[key];
    if (typeof value !== 'string') error('wrong-type', pointer(path, key), 'Expected a string.', index);
    else if (nonempty && value.length === 0) error('bad-value', pointer(path, key), 'Expected a non-empty string.', index);
  }
  function time(o: Record<string, unknown>, key: string, path: string, index?: number): void {
    const value = o[key];
    if (has(o, key) && (!finite(value) || value <= 0)) {
      error('bad-time', pointer(path, key), 'Expected a finite positive number of seconds.', index);
    }
  }
  function bag(o: Record<string, unknown>, key: string, path: string, index?: number): void {
    if (has(o, key) && !object(o[key])) error('wrong-type', pointer(path, key), 'Expected an object.', index);
  }
  function condition(value: unknown, path: string, index: number, wait: boolean): void {
    if (!object(value)) { error('wrong-type', path, 'Expected a condition object.', index); return; }
    const branches = wait ? ['signal', 'simSeconds'] : ['signal', 'query'];
    const selected = branches.filter(key => has(value, key));
    if (selected.length !== 1) error('bad-value', path, 'Expected exactly one condition form.', index);
    // Check all supplied forms, even when they conflict, to collect independent errors.
    const allowed = new Set<string>();
    if (has(value, 'signal')) {
      ['signal', 'op', 'value'].forEach(key => allowed.add(key));
      fields(value, Object.keys(value), ['signal', 'value'], path, index);
      text(value, 'signal', path, index);
    }
    if (wait && has(value, 'simSeconds')) { allowed.add('simSeconds'); time(value, 'simSeconds', path, index); }
    if (!wait && has(value, 'query')) {
      ['query', 'args', 'path', 'op', 'value', 'expect'].forEach(key => allowed.add(key));
      text(value, 'query', path, index, true);
      text(value, 'path', path, index);
      bag(value, 'args', path, index);
      bag(value, 'expect', path, index);
    }
    // With no discriminator, recognize the vocabulary but still report the missing shape.
    if (selected.length === 0) {
      (wait ? ['signal', 'simSeconds', 'op', 'value'] : ['signal', 'query', 'args', 'path', 'op', 'value', 'expect'])
        .forEach(key => allowed.add(key));
    }
    fields(value, [...allowed], [], path, index);
    if (has(value, 'op') && (typeof value.op !== 'string' || !OPS.includes(value.op))) {
      error('bad-op', pointer(path, 'op'), 'Unsupported comparison operator.', index);
    }
    if (has(value, 'value')) {
      const v = value.value;
      const valid = typeof v === 'boolean' || finite(v) || (!wait && !has(value, 'signal') && typeof v === 'string');
      if (!valid) error('bad-value', pointer(path, 'value'), 'Invalid comparison value.', index);
    }
  }
  if (!object(input)) {
    return { ok: false, errors: [{ code: 'wrong-type', message: 'Expected a test case object.', path: '' }] };
  }
  fields(input, ['$schema', 'name', 'document', 'timeoutSec', 'steps'], ['name', 'timeoutSec', 'steps'], '');
  text(input, '$schema', '');
  text(input, 'name', '', undefined, true);
  text(input, 'document', '');
  time(input, 'timeoutSec', '');
  const steps: TestStep[] = [];
  if (has(input, 'steps') && !Array.isArray(input.steps)) error('wrong-type', '/steps', 'Expected an array.');
  if (Array.isArray(input.steps)) {
    if (input.steps.length === 0) error('empty-steps', '/steps', 'At least one step is required.');
    // Array.from also visits holes in array inputs.
    Array.from(input.steps).forEach((step: unknown, index: number) => {
      const path = `/steps/${index}`;
      if (!object(step)) { error('wrong-type', path, 'Expected a step object.', index); return; }
      const kinds = KINDS.filter(key => has(step, key));
      if (kinds.length !== 1) error('step-needs-exactly-one-of', path, 'Expected exactly one of do, wait, check or macro.', index);
      fields(step, [...KINDS, 'timeoutSec', 'note', ...(has(step, 'do') ? ['args'] : [])], [], path, index);
      text(step, 'note', path, index);
      time(step, 'timeoutSec', path, index);
      if (has(step, 'do')) { text(step, 'do', path, index, true); bag(step, 'args', path, index); }
      if (has(step, 'macro')) text(step, 'macro', path, index);
      if (has(step, 'wait')) condition(step.wait, `${path}/wait`, index, true);
      if (has(step, 'check')) condition(step.check, `${path}/check`, index, false);
      if (kinds.length === 1) steps.push({ ...step, kind: kinds[0] } as TestStep);
    });
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, testCase: {
    name: input.name as string, timeoutSec: input.timeoutSec as number, steps,
    ...(has(input, 'document') ? { document: input.document as string } : {}),
  } };
}
