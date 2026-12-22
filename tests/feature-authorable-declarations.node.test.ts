// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Source-only guard: never imports a feature body to verify its editor promise.
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import * as ts from 'typescript';
import { eagerGraph, PRIVATE_SRC, REPO_ROOT, resolveSpec } from './helpers/static-import-graph';

function source(file: string): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

function visit(node: ts.Node, inspect: (node: ts.Node) => void): void {
  inspect(node);
  ts.forEachChild(node, (child) => visit(child, inspect));
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  const field = object.properties.find((p) => p.name?.getText() === name);
  return field && ts.isPropertyAssignment(field) ? field.initializer : undefined;
}

function strings(expression: ts.Expression): string[] {
  expect(ts.isArrayLiteralExpression(expression), 'authorable declarations must be literal arrays').toBe(true);
  if (!ts.isArrayLiteralExpression(expression)) return [];
  return expression.elements.map((element) => {
    expect(ts.isStringLiteral(element), 'authorable declarations must be literal type names').toBe(true);
    return ts.isStringLiteral(element) ? element.text : '';
  });
}

/** Literal factory type or local Class.type, as used by the PLC registrations. */
function typeName(expression: ts.Expression | undefined, file: ts.SourceFile): string | undefined {
  if (!expression) return undefined;
  while (ts.isAsExpression(expression) || ts.isParenthesizedExpression(expression)) expression = expression.expression;
  if (ts.isStringLiteral(expression)) return expression.text;
  if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== 'type') return undefined;
  const className = expression.expression.getText();
  let result: string | undefined;
  visit(file, (node) => {
    if (!ts.isClassDeclaration(node) || node.name?.text !== className) return;
    for (const member of node.members) {
      if (ts.isPropertyDeclaration(member) && member.name.getText() === 'type'
        && member.modifiers?.some((m) => m.kind === ts.SyntaxKind.StaticKeyword)
        && member.initializer && ts.isStringLiteral(member.initializer)) result = member.initializer.text;
    }
  });
  return result;
}

// Keep the declaration trees for the tests that inspect them. For the much larger
// overlapping body graphs, retain only the factory names found in each source.
const declarationFiles = new Map<string, ts.SourceFile>();
const factoriesByFile = new Map<string, ReadonlySet<string>>();

function fileFactories(path: string): ReadonlySet<string> {
  const cached = factoriesByFile.get(path);
  if (cached) return cached;
  const file = declarationFiles.get(path) ?? source(path);
  const types = new Set<string>();
  // Material-flow definitions register an authorable schema adapter, not an engine
  // factory: an engine factory would suppress their continuous payload binding.
  const materialFlowImports = new Set<string>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || statement.importClause?.isTypeOnly) continue;
    for (const binding of bindings.elements) {
      if (!binding.isTypeOnly && ['defineMaterialFlow', 'defineLibraryComponent'].includes((binding.propertyName ?? binding.name).text)) {
        const target = resolveSpec(path, statement.moduleSpecifier.text);
        if (['src/core/material-flow/define-material-flow.ts', 'src/behaviors/_shared/define-library-component.ts',
          'src/behaviors/_shared/behavior-kit.ts'].some(module => target === resolve(REPO_ROOT, module))) {
          materialFlowImports.add(binding.name.text);
        }
      }
    }
  }
  visit(file, (node) => {
    if (!ts.isCallExpression(node)) return;
    const materialFlow = ts.isIdentifier(node.expression) && materialFlowImports.has(node.expression.text);
    if (!materialFlow && node.expression.getText() !== 'registerComponent') return;
    let factory = node.arguments[0];
    if (factory && ts.isIdentifier(factory)) {
      const name = factory.text;
      visit(file, candidate => {
        if (ts.isVariableDeclaration(candidate) && candidate.name.getText() === name && candidate.initializer) {
          factory = candidate.initializer;
        }
      });
    }
    if (!factory || !ts.isObjectLiteralExpression(factory)) return;
    const capabilities = property(factory, 'capabilities');
    const authorable = materialFlow ? property(factory, 'authorable')
      : capabilities && ts.isObjectLiteralExpression(capabilities) ? property(capabilities, 'authorable') : undefined;
    if (authorable?.kind !== ts.SyntaxKind.TrueKeyword) return;
    const type = typeName(property(factory, 'type'), file);
    if (type) types.add(type);
  });
  factoriesByFile.set(path, types);
  return types;
}

function authorableFactories(entry: string): Set<string> {
  const types = new Set<string>();
  for (const path of eagerGraph(entry)) {
    for (const type of fileFactories(path)) types.add(type);
  }
  return types;
}

describe('pending authorable declarations (plan-2361 F2)', () => {
  const directories = [resolve(REPO_ROOT, 'src/features'), resolve(PRIVATE_SRC, 'features')].filter(existsSync);
  const stubs = directories.flatMap((dir) => readdirSync(dir)
    .filter((name) => name.endsWith('.register.ts')).map((name) => resolve(dir, name)));

  const core = resolve(REPO_ROOT, 'src/core/engine/rv-lazy-core-components.ts');
  for (const path of [...stubs, core]) declarationFiles.set(path, source(path));

  for (const stub of stubs) {
    const file = declarationFiles.get(stub)!;
    visit(file, (node) => {
      if (!ts.isObjectLiteralExpression(node)) return;
      const declaration = property(node, 'authorableComponents');
      if (!declaration) return;
      it(`${relative(REPO_ROOT, stub)} promises only authorable factories in its body`, () => {
        const types = strings(declaration);
        const load = property(node, 'load');
        expect(load, 'declaration needs a lazy body').toBeDefined();
        const spec = load && /import\(['"]([^'"]+)['"]\)/.exec(load.getText())?.[1];
        const body = spec ? resolveSpec(stub, spec) : null;
        expect(body).toBeTruthy();
        const registered = authorableFactories(body!);
        for (const type of types) expect(registered.has(type), `${type} lacks an authorable factory in ${stub}`).toBe(true);
      });
    });
  }

  it('every lazy-core authorable declaration has a matching loader and authorable factory', () => {
    const file = declarationFiles.get(core)!;
    let declarations: string[] = [];
    let loaders: ts.ObjectLiteralExpression | undefined;
    visit(file, (node) => {
      if (!ts.isVariableDeclaration(node) || !node.initializer) return;
      if (node.name.getText() === 'AUTHORABLE_COMPONENTS') declarations = strings(node.initializer);
      if (node.name.getText() === 'LAZY' && ts.isObjectLiteralExpression(node.initializer)) loaders = node.initializer;
    });
    expect(declarations.length).toBeGreaterThan(0);
    for (const type of declarations) {
      const load = loaders && property(loaders, type);
      const spec = load && /import\(['"]([^'"]+)['"]\)/.exec(load.getText())?.[1];
      const body = spec ? resolveSpec(core, spec) : null;
      expect(body, `${type} lacks a core loader`).toBeTruthy();
      expect(authorableFactories(body!).has(type), `${type} lacks an authorable core factory`).toBe(true);
    }
  });
});
