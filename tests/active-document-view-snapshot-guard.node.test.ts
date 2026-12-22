// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// getActiveDocumentView applies copy policy and may allocate on every read.
// An object-valued snapshot then loops until React #185 crashes the entire HMI.
// Guard both tiers; the public tree must also be checked without a private sibling.
const ROOT = resolve(__dirname, '..');
const PRIVATE_SRC = resolve(ROOT, '../realvirtual-WebViewer-Private~/src');
/** Walking both source trees takes several seconds on the test host (same bound as the other tree guards). */
const TREE_SCAN_TIMEOUT_MS = 30_000;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

function snapshots(file: string, text: string): { line: number; snapshot: string }[] {
  const found: { line: number; snapshot: string }[] = [];
  // Avoid parsing unrelated source files while still walking the entire trees.
  if (!text.includes('useSyncExternalStore') || !text.includes('subscribeActiveDocumentView')) return found;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isHook = (ts.isIdentifier(callee) && callee.text === 'useSyncExternalStore')
        || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'useSyncExternalStore');
      const [subscribe, snapshot] = node.arguments;
      if (isHook && subscribe && ts.isIdentifier(subscribe) && subscribe.text === 'subscribeActiveDocumentView') {
        found.push({
          line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          snapshot: snapshot && ts.isIdentifier(snapshot) ? snapshot.text : snapshot?.getText(source) ?? '(missing)',
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe('active document view snapshots', () => {
  it('uses exactly getActiveDocumentViewVersion for every subscription in both source trees', () => {
    const roots = [resolve(ROOT, 'src'), ...(existsSync(PRIVATE_SRC) ? [PRIVATE_SRC] : [])];
    const calls = roots.flatMap(root => sourceFiles(root).flatMap(file =>
      snapshots(file, readFileSync(file, 'utf8')).map(call => ({
        ...call, file: relative(ROOT, file).replace(/\\/g, '/'),
      })),
    ));
    expect(calls.length, 'The source walk must find at least one active-document-view subscription').toBeGreaterThan(0);
    const violations = calls.filter(call => call.snapshot !== 'getActiveDocumentViewVersion');
    expect(violations.map(call => `${call.file}:${call.line}: ${call.snapshot}`)).toEqual([]);
  }, TREE_SCAN_TIMEOUT_MS);

  it('recognizes multiline calls and distinguishes the former unstable snapshot', () => {
    const calls = snapshots('fixture.tsx', `
      useSyncExternalStore(
        subscribeActiveDocumentView,
        getActiveDocumentViewVersion,
      );
      React.useSyncExternalStore(
        subscribeActiveDocumentView,
        () => getActiveDocumentView(),
      );
      // useSyncExternalStore(subscribeActiveDocumentView, ignoredComment);
    `);
    expect(calls.map(call => call.snapshot)).toEqual([
      'getActiveDocumentViewVersion', '() => getActiveDocumentView()',
    ]);
  });
});
