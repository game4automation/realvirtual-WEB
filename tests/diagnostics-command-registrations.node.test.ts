// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Plan-2733 widened plan-2399's click-only rule (commands-mcp rules 1-4). Alongside local diagnostics.export,
// diagnostics.report may send only with the user's explicit yes in userConfirmation, for every origin.
// diagnostics-report-command.test.ts checks that { send: true } without userConfirmation is refused.
// Scan every registration site in src/ and the optional Private neighbour for additional commands.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '..');
const PRIVATE = resolve(ROOT, '../realvirtual-WebViewer-Private~');
const ROOTS = [resolve(ROOT, 'src'), ...(existsSync(resolve(PRIVATE, 'src')) ? [resolve(PRIVATE, 'src')] : [])];
const FORBIDDEN = /^(?:diagnostics|report|support|feedback)\./;
const ALLOWED = new Set(['diagnostics.export', 'diagnostics.report']);

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path);
    return /\.tsx?$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) ? [path] : [];
  });
}

/** Every string that is the value of an `id` property (object literal or descriptor) - how commands name themselves. */
function commandIds(source: string): string[] {
  const ids: string[] = [];
  const file = ts.createSourceFile('x.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === 'id') {
      const value = node.initializer;
      if (ts.isStringLiteralLike(value)) ids.push(value.text);
      else if (ts.isTemplateExpression(value)) ids.push(value.head.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return ids;
}

const forbidden = (ids: string[]) => ids.filter(id => FORBIDDEN.test(id) && !ALLOWED.has(id));

describe('diagnostics command registrations across the source tree', () => {
  const files = ROOTS.flatMap(sources);
  const all = files.flatMap(path => commandIds(readFileSync(path, 'utf8')).map(id => ({ id, path })));

  it('finds both diagnostics commands and other command families at real registration sites', () => {
    const ids = new Set(all.map(entry => entry.id));
    expect(files.length).toBeGreaterThan(100);
    expect(ids.has('diagnostics.export')).toBe(true);
    expect(ids.has('diagnostics.report')).toBe(true);
    expect(ids.has('view.isolate')).toBe(true);
    expect(all.length).toBeGreaterThan(100);
  });

  it('allows only diagnostics.export and diagnostics.report in the diagnostics, report, support and feedback families', () => {
    expect(all.filter(entry => forbidden([entry.id]).length).map(entry => `${entry.id} in ${entry.path}`)).toEqual([]);
  });

  it('flags a forbidden command id, however it is spelled', () => {
    expect(forbidden(commandIds(`registry.register({ id: 'diagnostics.send', label: 'x' });`))).toEqual(['diagnostics.send']);
    expect(forbidden(commandIds(`const c = { id: "report.problem" };`))).toEqual(['report.problem']);
    expect(forbidden(commandIds('const c = { id: `support.${kind}` };'))).toEqual(['support.']);
    expect(forbidden(commandIds(`const c = { 'id': 'feedback.suggest' };`))).toEqual(['feedback.suggest']);
    expect(forbidden(commandIds(`const c = { id: 'diagnostics.export' };`))).toEqual([]);
  });
});
