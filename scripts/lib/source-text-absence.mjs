// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import ts from 'typescript';
import { posix } from 'node:path';

/**
 * Resolve only absence assertions on an unambiguous const readFileSync binding.
 * null means unknown: callers must conservatively attribute it to every target.
 * Parsing keeps comments, strings, nested expressions and shadowed bindings from
 * being mistaken for evidence that an assertion reads an unrelated source file.
 */
export function absenceReadFiles(text) {
  const source = ts.createSourceFile('guard.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  if (source.parseDiagnostics.length) return [null];
  const reads = new Set();
  const paths = new Set();
  const bindings = new Map();
  const assertions = [];
  const bind = (name, declaration) => {
    if (ts.isIdentifier(name)) {
      const previous = bindings.get(name.text) ?? [];
      bindings.set(name.text, [...previous, declaration]);
    } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const element of name.elements) if (ts.isBindingElement(element)) bind(element.name, declaration);
    }
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const module = node.moduleSpecifier.text;
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const specifier of named.elements) {
          const imported = (specifier.propertyName ?? specifier.name).text;
          if (module === 'node:fs' && imported === 'readFileSync') reads.add(specifier.name.text);
          if (module === 'node:path' && ['resolve', 'join'].includes(imported)) paths.add(specifier.name.text);
        }
      }
    }
    if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isBindingElement(node)
      || ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node)
      || ts.isImportEqualsDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)
      || ts.isClassDeclaration(node) || ts.isClassExpression(node) || ts.isEnumDeclaration(node)) {
      if (node.name) bind(node.name, node);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ['toContain', 'toMatch'].includes(node.expression.name.text)) {
      const not = node.expression.expression;
      if (ts.isPropertyAccessExpression(not) && not.name.text === 'not') assertions.push(not.expression);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);

  const imported = (names, node) => ts.isIdentifier(node) && names.has(node.text)
    && bindings.get(node.text)?.length === 1;
  const literal = (node) => node && ts.isStringLiteralLike(node) ? node.text : null;
  return assertions.map((subject) => {
    if (!ts.isCallExpression(subject) || !ts.isIdentifier(subject.expression)
      || subject.expression.text !== 'expect' || !subject.arguments[0]
      || !ts.isIdentifier(subject.arguments[0])) return null;
    const declarations = bindings.get(subject.arguments[0].text);
    if (declarations?.length !== 1) return null;
    const declaration = declarations[0];
    if (!ts.isVariableDeclaration(declaration) || !ts.isVariableDeclarationList(declaration.parent)
      || !(declaration.parent.flags & ts.NodeFlags.Const)) return null;
    // Only a statement binding in a containing block; loop and parameter scopes stay unknown.
    const statement = declaration.parent.parent;
    if (!ts.isVariableStatement(statement)) return null;
    const scope = statement.parent;
    if ((!ts.isBlock(scope) && !ts.isSourceFile(scope))
      || subject.pos < scope.pos || subject.end > scope.end) return null;
    const read = declaration.initializer;
    if (!read || !ts.isCallExpression(read) || !imported(reads, read.expression)) return null;
    const path = read.arguments[0];
    let file = literal(path);
    if (path && ts.isCallExpression(path) && imported(paths, path.expression)) {
      const args = [...path.arguments];
      // A single opaque root is allowed, followed only by literal path segments.
      if (args.length > 1 && ts.isIdentifier(args[0])) args.shift();
      const segments = args.map(literal);
      if (segments.some(segment => segment === null)) return null;
      file = segments.join('/');
    }
    if (file === null) return null;
    file = posix.normalize(file.replace(/\\/g, '/')).replace(/^(?:\.\.\/)+/, '');
    return file.startsWith('src/') ? file : null;
  });
}
