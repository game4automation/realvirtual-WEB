// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { resolveExtensionsRoot } from './rv-extensions-root.mjs';

export const WEB = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const privateCandidates = ['../realvirtual-WebViewer-Private~', '../realvirtual-web-pro'].map(p => resolve(WEB, p));
export const PRIVATE = privateCandidates.find(p => existsSync(resolve(p, 'src'))) ?? privateCandidates[0];
export const HAS_PRIVATE = existsSync(resolve(PRIVATE, 'src'));
const norm = p => p.replace(/\\/g, '/');
// Stable fixture identities describe repositories, not their checkout directory names.
const moduleRoots = [['realvirtual-WebViewer~', WEB], ['realvirtual-WebViewer-Private~', PRIVATE]];
export function moduleId(path) {
  for (const [id, root] of moduleRoots) {
    const rel = norm(relative(root, path));
    if (!rel || (rel !== '..' && !rel.startsWith('../') && !/^[A-Za-z]:/.test(rel))) return rel ? `${id}/${rel}` : id;
  }
  return norm(relative(resolve(WEB, '..'), path));
}

export function modulePath(id) {
  for (const [prefix, root] of moduleRoots) {
    if (id === prefix || id.startsWith(prefix + '/')) return resolve(root, id.slice(prefix.length + 1));
  }
  throw new Error(`Unknown phase-0 module identity: ${id}`);
}

export const isPrivateModule = id => id === 'realvirtual-WebViewer-Private~' || id.startsWith('realvirtual-WebViewer-Private~/');

/** AST edges retain type edges for inventory, but never execute them in a lazy walk. */
export function parseEdges(source, file = 'module.ts') {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const edges = [];
  function add(node, literal, kind, names = []) {
    edges.push({ specifier: literal.text, kind, names,
      line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
  }
  function visit(node) {
    if (ts.isImportDeclaration(node)) {
      const c = node.importClause, b = c?.namedBindings;
      const onlyTypes = c?.isTypeOnly || (!c?.name && b && ts.isNamedImports(b)
        && b.elements.length > 0 && b.elements.every(e => e.isTypeOnly));
      const names = b && ts.isNamedImports(b) ? b.elements.map(e => (e.propertyName ?? e.name).text)
        : b ? ['*'] : c?.name ? ['default'] : [];
      add(node, node.moduleSpecifier, onlyTypes ? 'type' : 'static', names);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const onlyTypes = node.isTypeOnly || (node.exportClause && ts.isNamedExports(node.exportClause)
        && node.exportClause.elements.length > 0 && node.exportClause.elements.every(e => e.isTypeOnly));
      add(node, node.moduleSpecifier, onlyTypes ? 'type' : 'static', ['re-export']);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = node.arguments[0];
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) add(node, arg, 'dynamic');
      else edges.push({ specifier: node.getText(sf), kind: 'computed', names: [],
        line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
      && node.moduleReference.expression) {
      add(node, node.moduleReference.expression, node.isTypeOnly ? 'type' : 'static', ['require']);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return edges;
}

export function resolveEdge(from, specifier) {
  const spec = specifier.split('?')[0];
  let base;
  if (spec.startsWith('.')) base = resolve(dirname(from), spec);
  else if (spec.startsWith('@rv-private/')) base = resolve(HAS_PRIVATE
    ? resolve(PRIVATE, 'src') : resolve(WEB, 'src/private-stubs'), spec.slice(12));
  else if (spec.startsWith('@rv/')) base = resolve(WEB, 'src', spec.slice(4));
  else if (spec === '@rv-ext' || spec.startsWith('@rv-ext/')) {
    base = resolve(resolveExtensionsRoot({ viteRoot: WEB }).aliasTarget, spec === '@rv-ext' ? '' : spec.slice(8));
  } else return null;
  const stem = base.replace(/\.js$/, '');
  for (const path of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}.mjs`, `${stem}.js`,
    resolve(base, 'index.ts'), resolve(base, 'index.tsx')]) {
    if (/\.(?:tsx?|m?js)$/.test(path) && existsSync(path) && statSync(path).isFile()) return resolve(path);
  }
  return null;
}

export function codeFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory()
    ? codeFiles(resolve(dir, e.name)) : /\.(?:tsx?|m?js)$/.test(e.name) && !e.name.endsWith('.d.ts')
      ? [resolve(dir, e.name)] : []).sort();
}

export function graph(files) {
  return new Map(files.map(file => [file, parseEdges(readFileSync(file, 'utf8'), file)
    .map(e => ({ ...e, target: e.kind === 'computed' ? null : resolveEdge(file, e.specifier) }))]));
}

/** Lazy traversal resolves and reads every discovered module; returns witness paths for failures. */
export function staticReachable(entry, modules = new Map()) {
  const paths = new Map([[entry, [entry]]]), queue = [entry];
  for (let i = 0; i < queue.length; i++) {
    const file = queue[i];
    if (!modules.has(file)) modules.set(file, graph([file]).get(file));
    for (const edge of modules.get(file)) {
      if (edge.kind !== 'static' || !edge.target || paths.has(edge.target)) continue;
      paths.set(edge.target, [...paths.get(file), edge.target]); queue.push(edge.target);
    }
  }
  return paths;
}

export function coreMcpEdges(modules) {
  return [...modules].filter(([file]) => norm(file).startsWith(norm(resolve(WEB, 'src/core')) + '/'))
    .flatMap(([file, edges]) => edges.filter(e => e.target && norm(e.target).startsWith(norm(resolve(WEB, 'src/plugins/mcp-bridge')) + '/')
      && /^rv-mcp-robot-.*\.ts$/.test(e.target.split(/[\\/]/).pop()))
      .map(e => ({ from: moduleId(file), to: moduleId(e.target), kind: e.kind, names: e.names })))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

export function collisionConsumers(modules) {
  return [...modules].flatMap(([file, edges]) => edges.filter(e => e.target
    && /(?:rv-collision-pose-check|rv-collision-kernel[^/]*)\.(?:ts|js)$/.test(norm(e.target)))
    .map(e => ({ test: moduleId(file), module: moduleId(e.target), kind: e.kind, names: e.names })))
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
