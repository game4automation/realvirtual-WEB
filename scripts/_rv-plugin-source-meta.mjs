// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// What a production build may know about a project plugin file: NOT its text, only the
// answers two questions need — which models an aggregator declares (`models: [...]`) and
// whether the file exports the register/unregister pair. Read from the TypeScript AST, like
// `modelNamesPlugin()`: only static string literals count, a comment or a template literal with
// an interpolation never does. The dev-server path (src/core/rv-model-plugin-manager.ts,
// `declaredModelsIn` / `scanPluginExportsIn`) stays a regex over the raw text it already has;
// tests/plugin-source-not-shipped.node.test.ts keeps both in step on the spellings that occur.

import { createRequire } from 'node:module';

const ts = createRequire(import.meta.url)('typescript');

const REGISTER = 'registerModelPlugins';
const UNREGISTER = 'unregisterModelPlugins';

const hasExport = (node) => !!ts.getModifiers?.(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);

/** Names a binding introduces, destructured ones included (`export const { a, b: [c] } = x`). */
function bindingNames(name, out) {
  if (ts.isIdentifier(name)) out.push(name.text);
  else for (const element of name.elements) if (!ts.isOmittedExpression(element)) bindingNames(element.name, out);
  return out;
}

const unwrap = (expression) => {
  let node = expression;
  while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node) || ts.isParenthesizedExpression(node)
    || ts.isTypeAssertionExpression(node))) node = node.expression;
  return node;
};

const staticStrings = (array) => array.elements
  .filter((item) => ts.isStringLiteral(item) || ts.isNoSubstitutionTemplateLiteral(item))
  .map((item) => item.text);

/**
 * @param {string} source
 * @param {string} [fileName] the real file name: `.ts` parses as TypeScript (where `<T>(a: T) => a` is a
 *   generic arrow function), `.tsx` as TSX. Without a name only a `.tsx` extension would select TSX, so
 *   no name means TypeScript.
 * @returns {{ declaredModels: string[], hasRegister: boolean, hasUnregister: boolean }}
 */
export function extractPluginSourceMeta(source, fileName = 'plugin.ts') {
  const kind = /\.tsx$/i.test(String(fileName)) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(String(fileName), String(source ?? ''), ts.ScriptTarget.Latest, true, kind);
  const exported = new Set();
  let declaredModels = null;

  const visit = (node) => {
    // `export function f`, `export const f`, `export const { f } = x`, `export class f`.
    if (hasExport(node)) {
      if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) exported.add(node.name.text);
      if (ts.isVariableStatement(node)) {
        for (const declaration of node.declarationList.declarations) bindingNames(declaration.name, []).forEach((n) => exported.add(n));
      }
    }
    // `export { f }`, `export { g as f }`, `export { f } from './x'`.
    if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const specifier of node.exportClause.elements) exported.add(specifier.name.text);
    }
    if (declaredModels === null) {
      let value = null;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'models') value = node.initializer;
      else if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === 'models') value = node.initializer;
      const array = value ? unwrap(value) : null;
      if (array && ts.isArrayLiteralExpression(array)) declaredModels = staticStrings(array);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);

  return { declaredModels: declaredModels ?? [], hasRegister: exported.has(REGISTER), hasUnregister: exported.has(UNREGISTER) };
}
