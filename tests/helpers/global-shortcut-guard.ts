// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { REPO_ROOT, resolveSpec } from './static-import-graph';

type FunctionBody = ts.FunctionDeclaration | ts.MethodDeclaration | ts.ArrowFunction | ts.FunctionExpression;
interface Binding { fn: FunctionBody; scope: ts.Node }
interface Module {
  ast: ts.SourceFile;
  bindings: Map<string, Binding[]>;
  imports: Map<string, { file: string; name: string }>;
}
export interface GlobalKeyHandler {
  file: string;
  callback: string;
  line: number;
  guarded: boolean;
}

function unwrap(expression: ts.Expression): ts.Expression {
  while (ts.isAsExpression(expression) || ts.isParenthesizedExpression(expression)
    || ts.isNonNullExpression(expression) || ts.isTypeAssertionExpression(expression)) expression = expression.expression;
  return expression;
}

function nameOf(expression: ts.Node): string {
  if (ts.isIdentifier(expression) || ts.isStringLiteral(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression) return nameOf(expression.argumentExpression);
  return expression.getText();
}

function isFunction(node: ts.Node): node is FunctionBody {
  return ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)
    || ts.isArrowFunction(node) || ts.isFunctionExpression(node);
}

function enclosingScope(node: ts.Node, member: boolean): ts.Node {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isSourceFile(parent) || ts.isClassDeclaration(parent)
      || (!member && ts.isBlock(parent))) return parent;
  }
  return node.getSourceFile();
}

/** Parse only, never execute source modules or build a TypeScript program. */
export function createGlobalShortcutScanner(read: (file: string) => string = file => readFileSync(file, 'utf8')) {
  const modules = new Map<string, Module>();
  const leaf = resolve(REPO_ROOT, 'src/core/rv-editable-target.ts');

  function moduleFor(file: string): Module {
    const cached = modules.get(file);
    if (cached) return cached;
    const ast = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const module: Module = { ast, bindings: new Map(), imports: new Map() };
    modules.set(file, module);
    function binding(name: string, fn: FunctionBody, member: boolean): void {
      const entries = module.bindings.get(name) ?? [];
      entries.push({ fn, scope: enclosingScope(fn, member) });
      module.bindings.set(name, entries);
    }
    function visit(node: ts.Node): void {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveSpec(file, node.moduleSpecifier.text);
        const named = node.importClause?.namedBindings;
        if (target && named && ts.isNamedImports(named)) {
          for (const spec of named.elements) module.imports.set(spec.name.text,
            { file: target, name: (spec.propertyName ?? spec.name).text });
        }
      }
      if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveSpec(file, node.moduleSpecifier.text);
        if (target && node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const spec of node.exportClause.elements) module.imports.set(spec.name.text,
            { file: target, name: (spec.propertyName ?? spec.name).text });
        }
      }
      if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.name && node.body) {
        binding(nameOf(node.name), node, ts.isMethodDeclaration(node));
      } else if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
        const parent = node.parent;
        if ((ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent)) && parent.name) {
          binding(nameOf(parent.name), node, ts.isPropertyDeclaration(parent));
        } else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          binding(nameOf(parent.left), node, !ts.isIdentifier(parent.left));
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    return module;
  }

  function followsGuard(file: string, expression: ts.Expression, seen: Set<ts.Node>): boolean {
    const ref = unwrap(expression);
    if (ts.isArrowFunction(ref) || ts.isFunctionExpression(ref)) return bodyHasGuard(file, ref, seen);
    const name = nameOf(ref);
    return followsName(file, name, ref, seen);
  }

  function followsName(file: string, name: string, reference: ts.Node, seen: Set<ts.Node>): boolean {
    if (file === leaf && (name === 'isEditableEvent' || name === 'isEditableTarget')) return true;
    const module = moduleFor(file);
    // Choose the closest lexical binding; another callback with the same name must
    // not make a newly added, unguarded callback in a different effect pass.
    for (let scope: ts.Node | undefined = reference; scope; scope = scope.parent) {
      const entries = module.bindings.get(name)?.filter(entry => entry.scope === scope);
      if (entries?.length) return entries.every(entry => bodyHasGuard(file, entry.fn, seen));
    }
    const imported = module.imports.get(name);
    if (!imported) return false;
    const other = moduleFor(imported.file);
    if (seen.has(other.ast)) return false;
    const next = new Set(seen).add(other.ast);
    return followsName(imported.file, imported.name, other.ast, next);
  }

  function bodyHasGuard(file: string, fn: FunctionBody, seen: Set<ts.Node>): boolean {
    if (seen.has(fn) || !fn.body) return false;
    const next = new Set(seen).add(fn);
    let guarded = false;
    function visit(node: ts.Node): void {
      if (guarded || isFunction(node)) return; // Uncalled nested functions do not guard this handler.
      if (ts.isCallExpression(node) && followsGuard(file, node.expression, next)) { guarded = true; return; }
      ts.forEachChild(node, visit);
    }
    visit(fn.body);
    return guarded;
  }

  function scan(file: string, exempt: (callback: string) => boolean = () => false): GlobalKeyHandler[] {
    const { ast } = moduleFor(file);
    const handlers: GlobalKeyHandler[] = [];
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.arguments.length >= 2) {
        const access = node.expression;
        if ((ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access))
          && ts.isIdentifier(access.expression) && ['document', 'window'].includes(access.expression.text)) {
          // Also inspect dynamic event lists / computed add-remove dispatch. These
          // need a guard or a reviewed exception, so a nonliteral cannot hide a shortcut.
          const addsListener = ts.isPropertyAccessExpression(access) ? access.name.text === 'addEventListener'
            : access.argumentExpression?.getText(ast).includes('addEventListener');
          const type = unwrap(node.arguments[0]);
          if (addsListener && (!ts.isStringLiteral(type) || type.text === 'keydown')) {
            const callback = unwrap(node.arguments[1]);
            const name = nameOf(callback);
            handlers.push({ file, callback: name,
              line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1,
              guarded: !exempt(name) && followsGuard(file, callback, new Set()) });
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(ast);
    return handlers;
  }
  return { scan };
}
