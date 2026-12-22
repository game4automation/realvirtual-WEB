// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { WEB as GRAPH_WEB, HAS_PRIVATE, codeFiles, graph, coreMcpEdges, parseEdges, staticReachable, moduleId, modulePath, isPrivateModule } from '../scripts/lib/robotics-phase0-graph.mjs';
import { roboticsEntries, roboticsLazyModules, roboticsRefactorModules } from './helpers/robotics-phase0-modules';
import baseline from './fixtures/robotics-phase0-inventory.json';

const WEB = fileURLToPath(new URL('..', import.meta.url));
const available = (id: string) => HAS_PRIVATE || !isPrivateModule(id);
const protectedModules = roboticsLazyModules.filter(available);
if (!HAS_PRIVATE) console.info('[phase0 graph] Private sibling absent: skipping Private roots and protected modules: '
  + [...roboticsEntries, ...roboticsLazyModules].filter(isPrivateModule).join(', '));

describe('plan-2555 phase 0 real import graph', () => {
  it('pins every static/dynamic/type core -> robot MCP edge, including pose helpers', () => {
    expect(resolve(WEB)).toBe(GRAPH_WEB);
    const edges = coreMcpEdges(graph(codeFiles(resolve(WEB, 'src/core'))));
    for (const id of roboticsRefactorModules.filter(available)) expect(existsSync(modulePath(id)), id).toBe(true);
    expect(edges.length).toBeGreaterThan(5);
    expect(edges).toEqual(baseline.coreMcpEdges.filter(e => available(e.from) && available(e.to)));
  }, 30_000);

  it('parses multiline/re-export/inline imports and ignores comments, strings and type-only edges', () => {
    const edges = parseEdges(`
      // import fake from './comment';
      const text = "import('./string')";
      import type { A } from './type';
      import { type A, type B } from './inline-types';
      import { type A, B } from './mixed'; export { B } from './barrel';
      export type { C } from './export-type';
      const load = () => import('./body', { with: { type: 'json' } });
      import './side-effect'; const computed = () => import(variable);
    `);
    expect(edges.map(({ specifier, kind }) => [specifier, kind])).toEqual([
      ['./type', 'type'], ['./inline-types', 'type'], ['./mixed', 'static'],
      ['./barrel', 'static'], ['./export-type', 'type'], ['./body', 'dynamic'],
      ['./side-effect', 'static'], ['import(variable)', 'computed'],
    ]);
  });

  for (const entry of roboticsEntries) {
    it.skipIf(!available(entry))(`keeps robot implementations lazy from ${entry}${available(entry) ? '' : ' (Private sibling absent)'}`, () => {
      const modules = new Map();
      const paths = staticReachable(modulePath(entry), modules);
      expect(paths.size).toBeGreaterThan(0);
      if (entry.endsWith('/main.ts')) expect(paths.size).toBeGreaterThan(100);
      const violations: string[][] = [];
      for (const id of protectedModules) {
        const file = modulePath(id);
        expect(existsSync(file), `missing protected identity ${id}; move the guard with its implementation`).toBe(true);
        if (paths.has(file)) violations.push(paths.get(file)!.map(moduleId));
      }
      // No silent unresolved local TypeScript edges in the traversed graph.
      const unresolved = [...modules].flatMap(([file, edges]) => edges.filter((e: { kind: string; target: string | null; specifier: string }) =>
        e.kind === 'static' && !e.target && /^(\.|@rv(?:\/|-private\/|-projects\/|-ext(?:\/|$)))/.test(e.specifier)
        && !/\.(?:json|css|scss|svg|png|jpg|glb|wasm|md)(?:\?|$)/.test(e.specifier))
        .map((e: { specifier: string }) => `${moduleId(file)} -> ${e.specifier}`));
      expect(unresolved).toEqual([]);
      expect(violations).toEqual([]);
    }, 30_000);
  }

  it('detects an eager path through a neutral barrel while dynamic/type edges remain lazy', () => {
    const a = resolve(WEB, 'tests/entry.ts'), b = resolve(WEB, 'tests/neutral.ts'), c = resolve(WEB, 'tests/body.ts');
    for (const kind of ['static', 'dynamic', 'type']) {
      const modules = new Map([[a, [{ kind: 'static', target: b }]], [b, [{ kind, target: c }]], [c, []]]);
      const reached = staticReachable(a, modules);
      expect(reached.has(c)).toBe(kind === 'static');
      if (kind === 'static') expect(reached.get(c)).toEqual([a, b, c]);
    }
  });
});
