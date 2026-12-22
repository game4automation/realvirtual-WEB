// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** Inspect syntax nodes so every quote style and container uses the same guard. */
function nameTableViolations(source: string): string[] {
  const file = ts.createSourceFile('reference.ts', source, ts.ScriptTarget.Latest, true);
  const violations = new Set<string>();
  const pattern = /^[A-Z][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/;
  function visit(node: ts.Node): void {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (pattern.test(node.text)) violations.add(node.text);
    }
    const name = (node as ts.Node & { name?: ts.PropertyName }).name;
    if (name) {
      const text = ts.isIdentifier(name) || ts.isStringLiteral(name)
        || ts.isNoSubstitutionTemplateLiteral(name) || ts.isNumericLiteral(name)
        ? name.text : name.getText(file);
      if (pattern.test(text)) violations.add(text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  if (source.includes('FALLBACK_TARGETS')) violations.add('FALLBACK_TARGETS');
  return [...violations];
}

describe('reference field has no field-name target table', () => {
  it.each([
    "const target = 'A.b';",
    'const target = "A.b";',
    'const target = `A.b`;',
    "const targets = { 'A.b': 1 };",
    "const targets = new Map([['A.b', 1]]);",
    "const targets = [['A.b', 1]];",
  ])('detects a forbidden key in %s', source => {
    expect(nameTableViolations(source)).toContain('A.b');
  });

  it('detects the old fallback identifier', () => {
    expect(nameTableViolations('const FALLBACK_TARGETS = {};')).toContain('FALLBACK_TARGETS');
  });

  it('accepts the real reference-field source', () => {
    const source = readFileSync(new URL('../src/core/hmi/rv-reference-field.ts', import.meta.url), 'utf8');
    expect(nameTableViolations(source)).toEqual([]);
  });
});
