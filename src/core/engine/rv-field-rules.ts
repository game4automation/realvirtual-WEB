// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Condition, Operand, Rule } from './rv-field-rule-types';

/** Resolves effective candidate, inherited and default values outside this evaluator. */
export type FieldReader = ((field: string) => unknown) & {
  /** Optional scene-aware identity, including the field's storing occurrence. */
  referenceIdentity?: (field: string) => unknown;
  hasStored?: (field: string) => boolean;
};
export interface RuleFinding {
  id: string;
  severity: 'error' | 'warning';
  message: string;
  left?: string;
  fields: string[];
}

export function evalCondition(cond: Condition, read: FieldReader): boolean {
  // Empty all is true; empty any is false (the usual logical identities).
  if ('all' in cond) return cond.all.every(child => evalCondition(child, read));
  if ('any' in cond) return cond.any.some(child => evalCondition(child, read));
  if ('not' in cond) return !evalCondition(cond.not, read);
  if ('stored' in cond) return (read.hasStored?.(cond.field) ?? false) === cond.stored;
  const value = read(cond.field);
  if (value === undefined) return false;
  if ('eq' in cond) return value === cond.eq;
  if ('ne' in cond) return value !== cond.ne;
  return cond.in.some(candidate => value === candidate);
}

function operandValue(operand: Operand, read: FieldReader): number | undefined {
  if (typeof operand === 'string') {
    const value = read(operand);
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }
  if (typeof operand === 'number') return Number.isFinite(operand) ? operand : undefined;
  const pair = 'mul' in operand ? operand.mul : operand.add;
  const left = operandValue(pair[0], read);
  const right = operandValue(pair[1], read);
  if (left === undefined || right === undefined) return undefined;
  const result = 'mul' in operand ? left * right : left + right;
  return Number.isFinite(result) ? result : undefined;
}

export function conditionFields(cond: Condition): string[] {
  if ('field' in cond) return [cond.field];
  if ('not' in cond) return conditionFields(cond.not);
  return [...new Set(('all' in cond ? cond.all : cond.any).flatMap(conditionFields))];
}

function operandFields(operand: Operand): string[] {
  if (typeof operand === 'string') return [operand];
  if (typeof operand === 'number') return [];
  return ('mul' in operand ? operand.mul : operand.add).flatMap(operandFields);
}

export function ruleDependencies(rule: Rule): string[] {
  const fields = rule.rule === 'anySet' ? rule.fields : [...operandFields(rule.left), ...operandFields(rule.right)];
  return [...new Set([...fields, ...(rule.when ? conditionFields(rule.when) : [])])];
}

function ruleSatisfied(rule: Rule, read: FieldReader): boolean {
  if (rule.when && !evalCondition(rule.when, read)) return true;
  if (rule.rule === 'anySet') return rule.fields.some(field => {
    const value = read(field);
    return value !== undefined && value !== null && value !== '';
  });
  // Address-form references compare node identity, independently of component
  // type. Empty or unresolved references retain their own validation/verdict;
  // no display path is ever used as identity (node-identity 1/4).
  if (rule.rule === 'notEqual' && typeof rule.left === 'string' && typeof rule.right === 'string') {
    const left = read(rule.left), right = read(rule.right);
    if (object(left) && object(right)) {
      if (read.referenceIdentity) {
        const leftNode = read.referenceIdentity(rule.left), rightNode = read.referenceIdentity(rule.right);
        return leftNode === undefined || rightNode === undefined || leftNode !== rightNode;
      }
      if (typeof left.address === 'string' && typeof right.address === 'string') return left.address !== right.address;
    }
  }
  const left = operandValue(rule.left, read);
  const right = operandValue(rule.right, read);
  if (left === undefined || right === undefined) return true;
  switch (rule.rule) {
    case 'lessThan': return left < right;
    case 'lessOrEqual': return left <= right;
    case 'greaterThan': return left > right;
    case 'greaterOrEqual': return left >= right;
    case 'notEqual': return left !== right;
  }
}

export function evalRules(rules: readonly Rule[], read: FieldReader): RuleFinding[] {
  return rules.filter(rule => !ruleSatisfied(rule, read)).map(rule => ({
    id: rule.id, severity: rule.severity, message: rule.message,
    ...(rule.rule !== 'anySet' && typeof rule.left === 'string' ? { left: rule.left } : {}),
    fields: ruleDependencies(rule),
  }));
}

export function findingsForField(findings: RuleFinding[], field: string): RuleFinding[] {
  return findings.filter(finding => finding.fields.includes(field));
}

type ObjectValue = Record<string, unknown>;
function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function scalar(value: unknown): boolean {
  return value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value));
}
const comparisons = ['lessThan', 'lessOrEqual', 'greaterThan', 'greaterOrEqual', 'notEqual'];

/** Validates untrusted JSON metadata before the typed evaluation helpers are used. */
export function validateUiMeta(
  type: string,
  fieldMeta: Record<string, { visibleWhen?: Condition; unsetValue?: unknown }>,
  rules: Rule[] | undefined,
  knownFields: ReadonlySet<string>,
): string[] {
  const errors: string[] = [];
  const fail = (path: string, message: string): void => { errors.push(`${type}.${path}: ${message}`); };
  const field = (value: unknown, path: string): value is string => {
    if (typeof value !== 'string' || !value || /[.\[\]]/.test(value)) {
      fail(path, 'Expected a component field name without dots or indexes');
      return false;
    }
    if (!knownFields.has(value)) { fail(path, `Unknown field ${value}`); return false; }
    return true;
  };
  const keys = (value: ObjectValue, allowed: string[], path: string): void => {
    for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(path, `Unknown property ${key}`);
  };
  function condition(value: unknown, path: string, allowStored = true): string[] {
    if (!object(value)) { fail(path, 'Expected a condition object'); return []; }
    if ('field' in value && 'stored' in value) {
      field(value.field, path);
      keys(value, ['field', 'stored'], path);
      if (typeof value.stored !== 'boolean') fail(path, 'Expected stored boolean');
      if (!allowStored) fail(path, 'stored is only supported in visibleWhen, not rules[].when');
      return []; // Presence never evaluates another field's visibility.
    }
    if ('field' in value) {
      const validField = field(value.field, path);
      const ops = ['eq', 'ne', 'in'].filter(op => op in value);
      keys(value, ['field', ...ops], path);
      if (ops.length !== 1) fail(path, 'Expected exactly one of eq, ne, in');
      for (const op of ops) {
        if (op === 'in' ? !Array.isArray(value[op]) || !(value[op] as unknown[]).every(scalar) : !scalar(value[op])) {
          fail(path, `Invalid ${op} scalar value`);
        }
      }
      return validField ? [value.field as string] : [];
    }
    const ops = ['all', 'any', 'not'].filter(op => op in value);
    keys(value, ops, path);
    if (ops.length !== 1) { fail(path, 'Expected exactly one of all, any, not'); return []; }
    const op = ops[0];
    if (op === 'not') return condition(value.not, `${path}.not`, allowStored);
    if (!Array.isArray(value[op])) { fail(path, `Expected ${op} condition array`); return []; }
    return (value[op] as unknown[]).flatMap((child, index) => condition(child, `${path}.${op}[${index}]`, allowStored));
  }
  function operand(value: unknown, path: string): void {
    if (typeof value === 'string') { field(value, path); return; }
    if (typeof value === 'number' && Number.isFinite(value)) return;
    if (!object(value)) { fail(path, 'Invalid numeric operand'); return; }
    const ops = ['mul', 'add'].filter(op => op in value);
    keys(value, ops, path);
    if (ops.length !== 1) { fail(path, 'Expected exactly one of mul, add'); return; }
    const pair = value[ops[0]];
    if (!Array.isArray(pair) || pair.length !== 2) { fail(path, 'Expected two operands'); return; }
    pair.forEach((child, index) => operand(child, `${path}[${index}]`));
  }

  const dependencies = new Map<string, string[]>();
  for (const [name, meta] of Object.entries(fieldMeta)) {
    field(name, name);
    if (!object(meta)) { fail(name, 'Expected field metadata object'); continue; }
    if (meta.visibleWhen !== undefined) dependencies.set(name, condition(meta.visibleWhen, `${name}.visibleWhen`));
    if ('unsetValue' in meta && !scalar(meta.unsetValue)) fail(name, 'Invalid unsetValue scalar');
  }
  const visited = new Set<string>();
  const active = new Set<string>();
  function visit(name: string): void {
    if (active.has(name)) { fail(name, 'Visibility dependency cycle (including self-reference)'); return; }
    if (visited.has(name)) return;
    active.add(name);
    for (const dependency of dependencies.get(name) ?? []) visit(dependency);
    active.delete(name);
    visited.add(name);
  }
  for (const name of dependencies.keys()) visit(name);

  const ids = new Set<string>();
  if (rules !== undefined && !Array.isArray(rules)) fail('rules', 'Expected rule array');
  else for (const [index, rule] of (rules ?? []).entries()) {
    const path = `rules[${index}]`;
    if (!object(rule)) { fail(path, 'Expected rule object'); continue; }
    if (typeof rule.id !== 'string' || !rule.id.trim()) fail(path, 'Expected nonempty rule id');
    else if (ids.has(rule.id)) fail(path, `Duplicate rule id ${rule.id}`);
    else ids.add(rule.id);
    if (rule.severity !== 'error' && rule.severity !== 'warning') fail(path, 'Expected error or warning severity');
    if (typeof rule.message !== 'string' || !rule.message.trim()) fail(path, 'Expected nonempty message');
    if (rule.when !== undefined) condition(rule.when, `${path}.when`, false);
    const common = ['id', 'rule', 'when', 'message', 'severity'];
    if (rule.rule === 'anySet') {
      keys(rule, [...common, 'fields'], path);
      if (!Array.isArray(rule.fields)) fail(path, 'Expected anySet fields array');
      else rule.fields.forEach((name, i) => field(name, `${path}.fields[${i}]`));
    } else if (comparisons.includes(rule.rule)) {
      keys(rule, [...common, 'left', 'right'], path);
      operand(rule.left, `${path}.left`);
      operand(rule.right, `${path}.right`);
    } else fail(path, 'Unknown rule operator');
  }
  return errors;
}
