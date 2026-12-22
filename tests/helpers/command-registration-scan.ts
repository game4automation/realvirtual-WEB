// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { codeBytes, eagerEdges, norm, parseCodeSource, REPO_ROOT, resolveSpec } from './static-import-graph';
// @ts-expect-error -- plain Node .mjs implementation has no declarations.
import { PIN_METRIC } from '../../scripts/lib/eager-metric.mjs';

const metric = { metric: PIN_METRIC };
const src = resolve(REPO_ROOT, 'src');
export type Registrations = Readonly<Record<string, readonly string[]>>;

function parse(file: string, text = readFileSync(file, 'utf8')): ts.SourceFile {
  return parseCodeSource(file, text, file.endsWith('.tsx') ? ts.ScriptKind.TSX
    : file.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS);
}

/** Include side effects and re-exports. Mixed clauses carry values even with inline types. */
export function valueImports(source: ts.SourceFile): string[] {
  const values = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      const names = clause?.namedBindings;
      if (clause?.isTypeOnly || (!clause?.name && names && ts.isNamedImports(names)
        && names.elements.length && names.elements.every(e => e.isTypeOnly))) continue;
    } else if (ts.isExportDeclaration(statement)) {
      const names = statement.exportClause;
      if (statement.isTypeOnly || (names && ts.isNamedExports(names)
        && names.elements.length && names.elements.every(e => e.isTypeOnly))) continue;
    } else continue;
    if (statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)) {
      values.add(statement.moduleSpecifier.text);
    }
  }
  return [...values].sort();
}

function named(type: ts.TypeNode | undefined, name: string): boolean {
  return !!type && ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && type.typeName.text === name;
}

function descriptorArray(type?: ts.TypeNode): boolean {
  if (!type) return false;
  if (ts.isTypeOperatorNode(type)) return descriptorArray(type.type);
  if (ts.isArrayTypeNode(type)) return named(type.elementType, 'CommandDescriptor');
  return ts.isTypeReferenceNode(type) && (named(type, 'ReadonlyArray') || named(type, 'Array'))
    && named(type.typeArguments?.[0], 'CommandDescriptor');
}

function commandParameter(type: ts.TypeNode | undefined, arg: ts.Expression | undefined): boolean {
  if (named(type, 'CommandRegistry') || named(type, 'PluginCommandsFacade')) return true;
  if (!type) return false;
  let members = ts.isTypeLiteralNode(type) ? type.members : undefined;
  if (ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName)) {
    const name = type.typeName.text;
    for (const statement of type.getSourceFile().statements) {
      if (ts.isInterfaceDeclaration(statement) && statement.name.text === name) members = statement.members;
      if (ts.isTypeAliasDeclaration(statement) && statement.name.text === name
        && ts.isTypeLiteralNode(statement.type)) members = statement.type.members;
    }
  }
  if (!members) return false;
  return members.some(member => {
    if (member.name?.getText() !== 'register') return false;
    const signature = ts.isMethodSignature(member) ? member
      : ts.isPropertySignature(member) && member.type && ts.isFunctionTypeNode(member.type) ? member.type : undefined;
    const desc = signature?.parameters[0]?.type;
    if (named(desc, 'CommandDescriptor')) return true;
    // The feature loader deliberately accepts unknown to avoid depending on the registry.
    // Require a command-shaped payload here, never just a seam with a register method.
    if (desc?.kind !== ts.SyntaxKind.UnknownKeyword || !arg || !ts.isObjectLiteralExpression(arg)) return false;
    const keys = new Set(arg.properties.map(p => p.name?.getText()));
    return ['id', 'label', 'argsSchema', 'scope', 'impl'].every(key => keys.has(key));
  });
}

function registersCommand(call: ts.CallExpression): boolean {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== 'register') return false;
  const receiver = callee.expression;
  if (ts.isPropertyAccessExpression(receiver)) return receiver.name.text === 'commands';
  if (!ts.isIdentifier(receiver)) return false;
  for (let node: ts.Node | undefined = call.parent; node; node = node.parent) {
    if (!ts.isFunctionLike(node)) continue;
    const parameter = node.parameters.find(p => ts.isIdentifier(p.name) && p.name.text === receiver.text);
    if (parameter) return commandParameter(parameter.type, call.arguments[0])
      || parameter.initializer?.getText() === 'commandRegistry';
  }
  return receiver.text === 'commandRegistry';
}

/** Follow the descriptor supplied by a for-of loop, forEach callback or indexed access. */
function descriptorSource(call: ts.CallExpression): string | undefined {
  let expr = call.arguments[0];
  if (!expr) return;
  if (ts.isElementAccessExpression(expr)) expr = expr.expression;
  else if (ts.isIdentifier(expr)) {
    const name = expr.text;
    for (let node: ts.Node | undefined = call.parent; node; node = node.parent) {
      if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)
        && node.initializer.declarations[0].name.getText() === name) {
        expr = node.expression;
        break;
      }
      if (ts.isFunctionLike(node) && node.parameters[0]?.name.getText() === name
        && ts.isCallExpression(node.parent) && ts.isPropertyAccessExpression(node.parent.expression)
        && node.parent.expression.name.text === 'forEach') {
        expr = node.parent.expression.expression;
        break;
      }
    }
  }
  if (ts.isCallExpression(expr)) expr = expr.expression;
  return ts.isIdentifier(expr) ? expr.text : undefined;
}

/** Keys are relative to src. Only count an array producer when a registrar actually uses it. */
export function scanCommandRegistrations(graph: readonly string[], root = src): Registrations {
  const modules = new Map<string, string[]>();
  const producers = new Map<string, Set<string>>();
  const consumed = new Map<string, Set<string>>();
  const fileKey = (file: string) => norm(relative(root, file));
  for (const file of graph) {
    const text = readFileSync(file, 'utf8');
    // Cheap rejection only. Parse candidates one at a time without retaining the startup ASTs.
    if (!text.includes('register') && !text.includes('CommandDescriptor')) continue;
    const source = parse(file, text);
    const arrays = new Set<string>();
    const uses = new Set<string>();
    let registers = false;
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && registersCommand(node)) {
        registers = true;
        const name = descriptorSource(node);
        if (name) uses.add(name);
      }
      if (ts.isFunctionDeclaration(node) && node.name && node.body && descriptorArray(node.type)) {
        arrays.add(node.name.text);
      }
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
        const init = node.initializer;
        if (descriptorArray(node.type) || ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)
          || ts.isSatisfiesExpression(init) || ts.isAsExpression(init)) && descriptorArray(init.type))) {
          arrays.add(node.name.text);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    if (arrays.size) producers.set(fileKey(file), arrays);
    if (!registers) continue;
    modules.set(fileKey(file), valueImports(source));
    for (const statement of source.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteralLike(statement.moduleSpecifier)) continue;
      const names = statement.importClause?.namedBindings;
      if (!names || !ts.isNamedImports(names)) continue;
      for (const binding of names.elements) {
        if (!uses.has(binding.name.text)) continue;
        const target = resolveSpec(file, statement.moduleSpecifier.text, metric);
        if (!target) continue;
        const key = fileKey(target);
        if (!consumed.has(key)) consumed.set(key, new Set());
        consumed.get(key)!.add((binding.propertyName ?? binding.name).text);
      }
    }
  }
  for (const [file, names] of consumed) {
    if ([...names].some(name => producers.get(file)?.has(name))) {
      modules.set(file, valueImports(parse(resolve(root, file))));
    }
  }
  return Object.fromEntries([...modules].sort(([a], [b]) => a.localeCompare(b)));
}

/** Remove just this edge and walk again. Share the edge inventory across diagnostics on failure. */
function exclusiveBytes(graph: readonly string[], from: string, spec: string,
  edges: Map<string, ReturnType<typeof eagerEdges>>): number {
  const reachable = new Set<string>();
  const pending = [norm(graph[0])];
  const importer = norm(from);
  while (pending.length) {
    const file = pending.pop()!;
    if (reachable.has(file)) continue;
    reachable.add(file);
    if (!edges.has(file)) edges.set(file, eagerEdges(file, metric));
    for (const edge of edges.get(file)!) {
      if (edge.target && !(file === importer && edge.spec === spec)) pending.push(norm(edge.target));
    }
  }
  return graph.reduce((bytes, file) => bytes + (reachable.has(norm(file)) ? 0 : codeBytes(file)), 0);
}

export function registrationViolations(graph: readonly string[], current: Registrations,
  legacy: Registrations, allowed: readonly string[], root = src): string[] {
  const errors: string[] = [];
  const edges = new Map<string, ReturnType<typeof eagerEdges>>();
  for (const file of Object.keys(legacy)) {
    if (!Object.hasOwn(current, file)) errors.push(`src/${file} no longer registers eagerly — aus der Basisliste streichen`);
  }
  for (const [file, imports] of Object.entries(current)) {
    const from = resolve(root, file);
    for (const spec of imports) {
      const target = resolveSpec(from, spec, metric);
      if (legacy[file] ? legacy[file].includes(spec) : target && allowed.includes(norm(relative(root, target)))) continue;
      const problem = legacy[file] ? `frozen legacy module src/${file} gained a value import`
        : `src/${file} registers commands in the startup graph and value-imports`;
      errors.push(`${problem} '${spec}' (${exclusiveBytes(graph, from, spec, edges)} B exclusive). `
        + 'Keep the descriptor module data-only: move code behind impl: () => import(...), use `import type` for types.');
    }
  }
  return errors;
}
