// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { dynamicSpecifiers, eagerGraphPaths, norm, PRIVATE_SRC, REPO_ROOT as ROOT, resolveSpec, staticSpecifiers } from './helpers/static-import-graph';

const TABLE = resolve(ROOT, 'src/core/engine/rv-lazy-core-components.ts');
const tableSource = readFileSync(TABLE, 'utf8');
const entries = dynamicSpecifiers(tableSource);
// Known violations of "the embed graph contains no HMI module", tracked for removal
// (LOP #392 follow-up). This list may only shrink: never add an entry to make a
// failure go away; move the code instead.
//
// One decided exception (orchestrator for Thomas, 2026-11-24; documents and drafts are
// Vincent's area and he may reverse it): src/core/hmi/scene/rv-url-draft-freshness.ts was
// ADDED. It is about 8.7 KB of plain TypeScript from the scene store (draft freshness of a
// plain-URL built-in), mostly new code - not code moved out of scene-store.ts, which grew by
// 211 B. It reaches the embed only as a lazy chunk through import() from scene-store.ts and
// is loaded only for a draft/builtin: workspace; it imports no UI. The test "loads the
// plain-URL draft freshness module only lazily" below keeps those conditions true.
const URL_DRAFT_FRESHNESS = 'src/core/hmi/scene/rv-url-draft-freshness.ts';
// Registration card follow-up: the approved new leaf is plain error text, separate from license UI.
const LICENSE_ERROR_MESSAGES = 'src/core/hmi/license-error-messages.ts';
// plan-2718: the approved owner extraction is eager bookkeeping; the GLB continuation shares the existing lazy I/O edge.
const SCENE_OPEN_LIFECYCLE = 'src/core/hmi/scene/scene-store-open-lifecycle.ts';
const HMI_GRAPH_RATCHET: readonly string[] = JSON.parse(readFileSync(
  resolve(ROOT, 'tests/fixtures/embed-hmi-graph-ratchet.json'), 'utf8',
));
const forbidden = /^(?:react(?:-dom)?(?:\/|$)|@mui(?:\/|$)|monaco-editor(?:\/|$))/;

/** Include runtime import() chunks too: the embed's rule applies to every emitted chunk. */
function runtimeSpecifiers(source: string, file: string, statics = staticSpecifiers(source)): string[] {
  // The static guard is lexical. Only build an AST for possible import() calls,
  // including intervening comments, type arguments, optional calls and escaped keywords.
  if (!/\bimport\s*[(</?]/.test(source) && !source.includes('\\u')) return statics;
  const specifiers = [...statics];
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments.length === 1 && ts.isStringLiteral(node.arguments[0])) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return specifiers;
}

// All walks see the same files. Share ordered specifiers and resolutions, never traversal state.
const runtimeCache = new Map<string, {
  statics: string[];
  specifiers: string[];
  targets: Map<string, { entry: string | null; target: string | null }>;
}>();

function runtimeImports(file: string) {
  let imports = runtimeCache.get(file);
  if (!imports) {
    const source = file === TABLE ? tableSource : readFileSync(file, 'utf8');
    const statics = staticSpecifiers(source);
    imports = { statics, specifiers: runtimeSpecifiers(source, file, statics), targets: new Map() };
    runtimeCache.set(file, imports);
  }
  return imports;
}

function resolveRuntimeImport(file: string, specifier: string) {
  const { targets } = runtimeImports(file);
  const cached = targets.get(specifier);
  if (cached) return cached;

  // Lazy table entries must pass the eager guards' resolver. Only the closure
  // also follows relative engine JS helpers.
  const entry = resolveSpec(file, specifier);
  let target = entry;
  if (!target && specifier.startsWith('.') && /\.[cm]?jsx?$/.test(specifier)) {
    const helper = resolve(dirname(file), specifier);
    if (existsSync(helper)) target = helper;
  }
  const resolved = { entry, target };
  targets.set(specifier, resolved);
  return resolved;
}

function runtimeClosureOffenders(
  entry: string | readonly string[],
  onResolvedImport?: (importer: string, target: string, chain: readonly string[]) => void,
): string[] {
  const pending = typeof entry === 'string' ? [entry] : [...entry];
  const paths = new Map(pending.map(file => [file, [file]]));
  const seen = new Set<string>();
  const offenders: string[] = [];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of runtimeImports(file).specifiers) {
      if (forbidden.test(specifier)) offenders.push(`${relative(ROOT, file)}: ${specifier}`);
      const { target } = resolveRuntimeImport(file, specifier);
      if (target) {
        const chain = [...paths.get(file)!, target];
        if (!paths.has(target)) paths.set(target, chain);
        onResolvedImport?.(file, target, chain);
        pending.push(target);
      } else if (specifier.startsWith('.')
        && (!/\.[^/]+$/.test(specifier) || /\.[cm]?[jt]sx?$/.test(specifier))) {
        throw new Error(`Unresolved runtime import: ${file}: ${specifier}`);
      }
    }
  }
  return offenders.sort();
}

/** Read the actual lib.entry without evaluating configs that stage and delete build trees. */
function configuredLibEntry(config: string, sourceRoot: string): string {
  const ast = ts.createSourceFile(config, readFileSync(config, 'utf8'), ts.ScriptTarget.Latest, true);
  const paths: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isPropertyAssignment(node) && node.name.getText(ast) === 'lib'
      && ts.isObjectLiteralExpression(node.initializer)) {
      for (const property of node.initializer.properties) {
        if (!ts.isPropertyAssignment(property) || property.name.getText(ast) !== 'entry') continue;
        const value = property.initializer;
        if (ts.isCallExpression(value) && value.expression.getText(ast) === 'resolve'
          && value.arguments.length === 2 && ts.isStringLiteral(value.arguments[1])) {
          // BUILD_ROOT / privateRoot are staged copies; inspect their original source roots.
          paths.push(resolve(sourceRoot, value.arguments[1].text));
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  expect(paths, `${relative(ROOT, config)} must expose exactly one resolvable lib.entry`).toHaveLength(1);
  return paths[0];
}

function embedRuntimeEntries(): string[] {
  const community = configuredLibEntry(resolve(ROOT, 'vite.embed.config.ts'), ROOT);
  const proConfig = resolve(ROOT, 'vite.embed-pro.config.ts');
  const proHelpers = staticSpecifiers(readFileSync(proConfig, 'utf8'))
    .filter(specifier => specifier.endsWith('/embed-pro-config.mjs'));
  expect(proHelpers, 'the commercial config must still delegate its lib.entry to the shared helper').toHaveLength(1);
  const pro = configuredLibEntry(resolve(dirname(proConfig), proHelpers[0]), dirname(PRIVATE_SRC));
  // The commercial entry is Private/src/embed-pro/index.ts. Without the sibling checkout,
  // only the community entry and shared lazy table are resolvable here; do not read a remote tree.
  // The HMI ratchet deliberately leaves out the commercial entry even when Private
  // is present: its additional graph needs separate follow-up scope, not entries in
  // the community ratchet. Still resolve its configured path above to guard the seam.
  void pro;
  const roots = [community, TABLE];
  for (const entry of roots) expect(existsSync(entry), `Missing embed runtime entry: ${entry}`).toBe(true);
  return roots;
}

describe('embed lazy core runtime import boundary', () => {
  it('loads shared license error messages lazily without reaching license presentation UI', () => {
    for (const entry of embedRuntimeEntries()) { // startup graph: bundle-eager-imports.node.test.ts
      expect(eagerGraphPaths(entry).some(file => file.endsWith(LICENSE_ERROR_MESSAGES)),
        `${LICENSE_ERROR_MESSAGES} is eager in ${relative(ROOT, entry)}`).toBe(false);
    }
    const store = runtimeImports(resolve(ROOT, 'src/core/hmi/license-store.ts'));
    expect(store.statics.filter(specifier => specifier.endsWith('/license-error-messages'))).toEqual([]);
    expect(store.specifiers).toContain('./license-error-messages');
    expect(store.specifiers.includes('./license-presentation')).toBe(false);
    expect(runtimeClosureOffenders(resolve(ROOT, LICENSE_ERROR_MESSAGES))).toEqual([]);
  });

  it('keeps WebLink UI and shared target resolution outside the full viewer startup graph', () => {
    const paths = eagerGraphPaths(resolve(ROOT, 'src/main.ts'));
    for (const suffix of ['src/features/web-link.body.ts', 'src/core/engine/rv-web-link.ts',
      'src/core/engine/rv-web-link-host.ts', 'src/core/engine/rv-link-target.ts',
      'src/core/hmi/tooltip/metadata-link-resolver.ts', 'src/core/hmi/tooltip/WebLinkTooltipContent.tsx']) {
      expect(paths.some(file => file.endsWith(suffix)), `${suffix} leaked into startup`).toBe(false);
    }
  });

  it('loads the plain-URL draft freshness module only lazily (the decided ratchet exception)', () => {
    // No embed entry may load it statically: it must stay an on-demand chunk.
    for (const entry of embedRuntimeEntries()) {
      expect(eagerGraphPaths(entry).some(file => file.endsWith(SCENE_OPEN_LIFECYCLE)),
        `${SCENE_OPEN_LIFECYCLE} must stay behind the existing GLB I/O import`).toBe(false);
      expect(eagerGraphPaths(entry).some(file => file.endsWith(URL_DRAFT_FRESHNESS)),
        `${URL_DRAFT_FRESHNESS} is in the static graph of ${relative(ROOT, entry)}`).toBe(false);
    }
    // scene-store.ts reaches it through import() only, never through a static import.
    const store = runtimeImports(resolve(ROOT, 'src/core/hmi/scene/scene-store.ts'));
    expect(store.statics.filter(s => s.endsWith('/rv-url-draft-freshness'))).toEqual([]);
    // plan-2718: scene-store reaches the open lifecycle through the lazy GLB I/O chunk,
    // and only the open lifecycle imports the freshness module, through import().
    expect(dynamicSpecifiers(readFileSync(resolve(ROOT, 'src/core/hmi/scene/scene-store.ts'), 'utf8'))).toContain('./rv-scene-glb-io');
    const io = runtimeImports(resolve(ROOT, 'src/core/hmi/scene/rv-scene-glb-io.ts'));
    expect(io.statics).toContain('./scene-store-open-lifecycle');
    const open = runtimeImports(resolve(ROOT, SCENE_OPEN_LIFECYCLE));
    expect(open.statics.filter(s => s.endsWith('/rv-url-draft-freshness'))).toEqual([]);
    expect(open.specifiers).toContain('./rv-url-draft-freshness');
    // It imports no UI: nothing from React, MUI or Monaco, and no .tsx module.
    const own = runtimeImports(resolve(ROOT, URL_DRAFT_FRESHNESS));
    expect(own.specifiers.filter(s => forbidden.test(s) || s.endsWith('.tsx'))).toEqual([]);
  });

  it('derives its entries from the lazy table, including WebLink', () => {
    expect(entries.length).toBeGreaterThan(0);
    expect(entries).toContain('./rv-web-link');
  });

  it('ratchets HMI modules in the community embed runtime graph, including lazy chunks', () => {
    expect(HMI_GRAPH_RATCHET, 'Keep the HMI ratchet sorted and unique').toEqual([...new Set(HMI_GRAPH_RATCHET)].sort());
    const hmiRoot = `${norm(resolve(ROOT, 'src/core/hmi'))}/`;
    const reached = new Set<string>();
    const offenders = new Map<string, string>();
    // Strict by design: the startup-only exclusions in the first test do not establish
    // permission for an HMI chunk in the embed. Follow every runtime edge; no allowlist.
    // The original strict target above remains the goal; the explicit ratchet records
    // existing violations while enforcing every new edge and every removal.
    runtimeClosureOffenders(embedRuntimeEntries(), (_importer, target, chain) => {
      expect(norm(target).endsWith('/src/core/hmi/rv-robot-tool-socket-rule.ts'), chain.join(' -> ')).toBe(false);
      if (!norm(target).startsWith(hmiRoot)) return;
      const module = norm(relative(ROOT, target));
      reached.add(module);
      if (!HMI_GRAPH_RATCHET.includes(module) && !offenders.has(module)) {
        offenders.set(module, chain.map(file => norm(relative(ROOT, file))).join(' -> '));
      }
    });
    const chains = [...offenders.values()].sort();
    const stale = HMI_GRAPH_RATCHET.filter(module => !reached.has(module));
    expect({ chains, stale }, `New HMI imports:\n${chains.join('\n')}\nNo longer reached; remove it from the list:\n${stale.join('\n')}`)
      .toEqual({ chains: [], stale: [] });
  }, 15_000); // Whole-repo walk: 3.0-3.2 s on RAZOR after LOP #998 (7.1 s before); 5 s default left too little margin under suite load.

  it('WebLink has no transitive React, React DOM, MUI or Monaco runtime imports', () => {
    expect(runtimeClosureOffenders(resolve(ROOT, 'src/core/engine/rv-web-link.ts'))).toEqual([]);
  });

  it.each(entries)('%s and all its runtime chunks stay free of React, React DOM, MUI and Monaco', specifier => {
    const { entry } = resolveRuntimeImport(TABLE, specifier);
    expect(entry, `Unresolved lazy component: ${specifier}`).not.toBeNull();
    expect(runtimeClosureOffenders(entry!)).toEqual([]);
  });

  it('ignores type-only edges but includes mixed imports and runtime dynamic imports', () => {
    expect(runtimeSpecifiers(`
import type { ReactNode } from 'react';
import { type ComponentType } from 'react';
export type { Root } from 'react-dom/client';
type Module = typeof import('@mui/material');
import { type ReactNode, createElement } from 'react';
const load = () => import('react-dom/client');
`, 'fixture.ts')).toEqual(['react', 'react-dom/client']);
  });
});
