// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Guard: every `togglePdfDocument(...)` call in `src/` — and in the Private
 * sibling's `src/` when it is checked out — passes the viewer (4th argument).
 * `ui.panel.toggle` refuses without one ("No viewer", invisible), so a call
 * without it is a dead PDF link — the demo shipped four of them in 6.11.0–6.11.2,
 * the diagnosis dialog one more. The parameter stays optional in the signature; this scan is
 * what holds every caller to it.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';

const ROOT = resolve(__dirname, '..');
/** The Private sibling's callers count too when it is checked out (community clones have none). */
const PRIVATE_SRC = resolve(ROOT, '../realvirtual-WebViewer-Private~/src');

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(name) && !name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

describe('togglePdfDocument callers pass the viewer', () => {
  it('no call in src/ (and the Private src/ when present) leaves out the viewer argument', () => {
    const offenders: string[] = [];
    let calls = 0;
    const files = sources(join(ROOT, 'src'));
    if (existsSync(PRIVATE_SRC)) sources(PRIVATE_SRC, files);
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      if (!text.includes('togglePdfDocument(')) continue;
      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'togglePdfDocument') {
          calls++;
          const viewerArg = node.arguments[3];
          if (!viewerArg || viewerArg.kind === ts.SyntaxKind.UndefinedKeyword
            || (ts.isIdentifier(viewerArg) && viewerArg.text === 'undefined') || viewerArg.kind === ts.SyntaxKind.NullKeyword) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
            offenders.push(`${relative(ROOT, file).replace(/\\/g, '/')}:${line + 1}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    expect(calls, 'the scan found no call at all — the guard is blind').toBeGreaterThan(5);
    expect(offenders).toEqual([]);
  });
});
