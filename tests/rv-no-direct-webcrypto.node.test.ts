// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const core = fileURLToPath(new URL('../', import.meta.url));
const allowList: Record<string, string> = {
  'src/core/engine/rv-sha256.ts': 'The SHA-256 helper owns native dispatch and fallback.',
  'src/core/engine/rv-random-uuid.ts': 'The UUID helper owns native dispatch and fallback.',
  'src/core/engine/rv-model-content-ledger.ts': 'Checks subtle itself and owns an incremental hashing run.',
  'src/core/persistence/rv-crypto-utils.ts': 'AES and key derivation require subtle anyway.',
};

function hits(name: string, text: string): string[] {
  const source = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  function visit(node: ts.Node): void {
    // Receiver aliases are covered; extracted function references are not tracked.
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const method = ts.isPropertyAccessExpression(callee) ? callee.name.text
        : ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression)
          ? callee.argumentExpression.text : undefined;
      const first = node.arguments[0];
      const algorithm = first && ts.isObjectLiteralExpression(first)
        ? first.properties.find((property): property is ts.PropertyAssignment =>
          ts.isPropertyAssignment(property)
          && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
          && property.name.text === 'name')?.initializer : first;
      if (method === 'randomUUID' || (method === 'digest'
        && algorithm && ts.isStringLiteral(algorithm) && algorithm.text === 'SHA-256')) {
        const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
        found.push(`${name}:${line + 1}:${character + 1}: ${node.getText(source)}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return found;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|mjs)$/.test(entry.name)
      && !entry.name.includes('.test.') && !entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

describe('direct WebCrypto guard', () => {
  it.each([
    "crypto.subtle.digest('SHA-256', x)",
    "subtle.digest('SHA-256', x)",
    "s.digest('SHA-256', x)",
    'crypto.randomUUID()',
    'c.randomUUID()',
    "crypto['randomUUID']()",
    "s['digest']('SHA-256', x)",
    "s.digest({ name: 'SHA-256' }, x)",
    "s['digest']({ 'name': 'SHA-256' }, x)",
  ])('detects %s regardless of receiver', source => {
    expect(hits('memory.ts', source)).toHaveLength(1);
  });

  it.each([
    "hash.digest('hex')",
    "s['digest']('SHA-512', x)",
    "s.digest({ name: 'SHA-512' }, x)",
    "s.digest({ other: 'SHA-256' }, x)",
    "crypto['getRandomValues'](x)",
    "crypto['randomUUID']",
    "const { randomUUID } = crypto; randomUUID()",
    "const digest = s.digest; digest('SHA-256', x)",
  ])('permits calls outside the guard scope: %s', source => {
    expect(hits('memory.ts', source)).toEqual([]);
  });

  it.each(Object.entries(allowList))('keeps exemption %s current (%s)', (path) => {
    const absolute = join(core, path);
    expect(existsSync(absolute), path).toBe(true);
    expect(hits(path, readFileSync(absolute, 'utf8')), `Stale exemption: ${path}`).not.toEqual([]);
  });

  it('has no direct calls outside the documented exemptions', () => {
    const privateRoot = join(dirname(core.replace(/[\\/]$/, '')), 'realvirtual-WebViewer-' + 'Private~');
    const repos = [core];
    if (existsSync(join(privateRoot, 'src'))) repos.push(privateRoot);
    const violations = repos.flatMap(repo => sourceFiles(join(repo, 'src')).flatMap(file => {
      const path = relative(repo, file).replace(/\\/g, '/');
      if (repo === core && Object.hasOwn(allowList, path)) return [];
      return hits(`${repo === core ? 'core' : 'private'}/${path}`, readFileSync(file, 'utf8'));
    }));
    expect(violations, violations.join('\n')).toEqual([]);
  }, 30_000); // scans the whole public and private source tree; 5 s is too tight on the slower test machine
});
