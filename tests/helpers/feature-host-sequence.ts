// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import ts from 'typescript';

/** The one import the core host makes of the generated index (plan-2674 D6 = C, plan-2703 D1). */
export const CORE_INDEX_SPECIFIER = '../features/core-features.index';
const INDEX_EXPORT = 'CORE_FEATURES';

/**
 * Pure C guard (plan-2703 F5): the core host declares its features through the generated index and
 * keeps no hand list beside it. Required:
 *   - exactly one value import `import { CORE_FEATURES } from '../features/core-features.index'`
 *     (no alias, no namespace, no second import of the index);
 *   - no import of a `*.register` module, no `define…` binding and no `define…(…)` call anywhere;
 *   - `withCoreFeatures(<loader>)` iterates `CORE_FEATURES` in exactly one `for…of`, and the binding is
 *     used nowhere else (no slice, filter, spread or mutation that could change the sequence).
 * A comment or a string mentioning the index replaces none of this (the check reads the AST).
 */
export function assertHostCallsCoreIndex(hostSource: string): void {
  const source = ts.createSourceFile('feature-host.ts', hostSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let indexImports = 0;
  let indexBinding: ts.Identifier | null = null;
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause?.isTypeOnly) continue;
    if (/\.register$/.test(specifier)) throw new Error(`host: imports ${specifier} directly; declarations come from ${CORE_INDEX_SPECIFIER}`);
    const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? [...clause.namedBindings.elements] : [];
    for (const el of named) {
      const imported = (el.propertyName ?? el.name).text;
      if (!el.isTypeOnly && /^define\w+$/.test(imported)) throw new Error(`host: imports ${imported}; that is a hand list beside the index`);
    }
    if (specifier !== CORE_INDEX_SPECIFIER) continue;
    indexImports++;
    const only = named.length === 1 && !clause?.name ? named[0] : null;
    if (!only || only.isTypeOnly || only.propertyName || only.name.text !== INDEX_EXPORT) {
      throw new Error(`host: the index import must be exactly "import { ${INDEX_EXPORT} } from '${CORE_INDEX_SPECIFIER}'"`);
    }
    indexBinding = only.name;
  }
  if (indexImports !== 1 || !indexBinding) throw new Error(`host: expected exactly one import of ${CORE_INDEX_SPECIFIER}; found ${indexImports}`);

  const host = source.statements.find((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === 'withCoreFeatures');
  if (!host?.body) throw new Error('host: withCoreFeatures body not found');
  const parameter = host.parameters[0]?.name;
  if (!parameter || !ts.isIdentifier(parameter)) throw new Error('host: expected a feature-loader parameter');
  const body = host.body;

  let loops = 0;
  let uses = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /^define\w+$/.test(node.expression.text)) {
      throw new Error(`host: calls ${node.expression.text} by hand; declarations come from ${INDEX_EXPORT}`);
    }
    if (ts.isIdentifier(node) && node.text === INDEX_EXPORT && node !== indexBinding) {
      uses++;
      const loop = node.parent;
      if (ts.isForOfStatement(loop) && loop.expression === node && node.pos >= body.pos && node.end <= body.end) loops++;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (loops !== 1 || uses !== 1) {
    throw new Error(`host: withCoreFeatures must iterate ${INDEX_EXPORT} in exactly one for…of and use it nowhere else; found ${loops} loop(s), ${uses} use(s)`);
  }
}
