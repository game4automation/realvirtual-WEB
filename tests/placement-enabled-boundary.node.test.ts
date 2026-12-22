// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Placement switch transaction guard, following stored-ref-guard's public/private source walk. */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const privateRoot = resolve(root, '..', 'realvirtual-WebViewer-Private~');
const switches = new Set(['setEnabledAssignments', 'disablePlacement', 'enablePlacement', 'refreshEnabledBase']);
const switchNames = /\b(?:setEnabledAssignments|disablePlacement|enablePlacement|refreshEnabledBase)\b/;
const TREE_SCAN_TIMEOUT_MS = 30_000;
// plan-2405 Phase 3: the lazy apply handler owns switching inside the reset/rollback transaction.
const owners = new Set(['src/core/engine/rv-placement-instancer.ts', 'src/core/engine/rv-placement-enabled.ts',
  'src/core/engine/rv-placement-switch.ts',
  'src/core/params/rv-param-placement.ts', 'src/core/hmi/placement-enabled-command-impl.ts']);

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

/** Inspect code nodes so comments and string examples never count as callers. */
function switchCalls(source: string, file = 'probe.ts'): string[] {
  // Most files cannot contain a switch call. Match names before allocating an
  // AST, as the repository's other source guards do with their candidate lists.
  if (!switchNames.test(source) && !/\\u(?:\{[0-9a-f]+\}|[0-9a-f]{4})/i.test(source)) return [];
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const name = ts.isPropertyAccessExpression(expr) ? expr.name.text
        : ts.isElementAccessExpression(expr) && expr.argumentExpression && ts.isStringLiteral(expr.argumentExpression)
          ? expr.argumentExpression.text : ts.isIdentifier(expr) ? expr.text : '';
      if (switches.has(name)) found.push(name);
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

describe('Phase 2 placement switch boundary', () => {
  it('has no production switch caller outside the explicit lifecycle/apply owners, including the private tree when present', () => {
    const offenders: string[] = [];
    const trees = [root, ...(existsSync(join(privateRoot, 'src')) ? [privateRoot] : [])];
    for (const tree of trees) for (const file of sources(join(tree, 'src'))) {
      const path = relative(tree, file).replace(/\\/g, '/');
      if (tree === root && owners.has(path)) continue;
      for (const call of switchCalls(readFileSync(file, 'utf8'), file)) {
        offenders.push(`${tree === root ? 'core' : 'private'}/${path}: ${call}`);
      }
    }
    expect(offenders).toEqual([]);
  }, TREE_SCAN_TIMEOUT_MS);

  it('recognises direct, optional and bracket calls without matching declarations or comments', () => {
    expect(switchCalls(`
      // placements.disablePlacement(entry);
      const text = 'placements.enablePlacement(entry)';
      class Owner { setEnabledAssignments(value) {} }
      placements?.disablePlacement(entry);
      placements['enablePlacement'](entry);
      setEnabledAssignments(null);
      placements.refreshEnabledBase(node);
    `)).toEqual(['disablePlacement', 'enablePlacement', 'setEnabledAssignments', 'refreshEnabledBase']);
  });

  it('keeps AST admission for escaped identifiers and property names', () => {
    expect(switchCalls(String.raw`
      placements['disable\u0050lacement'](entry);
      placements.\u0065nablePlacement(entry);
    `)).toEqual(['disablePlacement', 'enablePlacement']);
  });
});
