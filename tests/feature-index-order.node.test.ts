// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2674 F6 (9.2, 9.5c) — the generated indices keep today's declaration order (D3).
 *
 * The call sequences below were recorded from the hand lists on the base commit
 * (WEB origin/main beba5f82f, `src/core/rv-viewer-features.ts` → `withCoreFeatures`). They are
 * immutable fixtures: never re-derive them from the markers or the manifest, because then the
 * test would compare the new order with itself. A deliberate order change edits the fixture and
 * names the plan in the same commit.
 *
 * The seam rule itself (declaration order for any define call, fakes and late declarations) is
 * checked by tests/seam-contract-features.node.test.ts; this file proves that the boot indices
 * produce exactly the recorded order (private: tests/feature-index-private.node.test.ts).
 */

import { isReleased } from '../src/core/rv-release-gate';
import { describe, it, expect, vi } from 'vitest';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CORE_INDEX_FILE, parseCoreIndex, renderCustomerWorkspacePlugins } from '../scripts/lib/feature-index.mjs';
import { FeatureLoader, type FeatureDefinition } from '../src/core/rv-feature-loader';
import { CORE_FEATURES } from '../src/features/core-features.index';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

/** WEB core host on beba5f82f: define calls of withCoreFeatures in source order (origin = 2nd argument). */
const BASE_CORE_SEQUENCE: ReadonlyArray<{ binding: string; origin: string | null }> = Object.freeze([
  { binding: 'defineLibrarySelectorFeature', origin: null },
  { binding: 'defineMovableFeature', origin: null },
  { binding: 'defineDataFeatures', origin: null },
  { binding: 'defineMUDataFeature', origin: null },
  { binding: 'defineMultiuserFeature', origin: null },
  { binding: 'defineLoadStackFeature', origin: null },
  { binding: 'defineParametricQuickEditFeature', origin: null },
  { binding: 'defineWebStartLayoutFeature', origin: null },
  { binding: 'defineCollisionFeature', origin: null },
  { binding: 'defineWebSoundEventFeature', origin: 'core' },
  { binding: 'defineWebLinkFeature', origin: 'core' },
  { binding: 'defineStateStatisticsFeature', origin: null },
  { binding: 'defineSimulationResetFeature', origin: null },
  { binding: 'defineDriveTextureScrollingFeature', origin: null },
  { binding: 'defineTransparencyFeature', origin: null },
  { binding: 'defineExternalAxisFeature', origin: null },
  { binding: 'definePoseSignalsFeature', origin: null },
  { binding: 'defineRobotQuickProgramFeature', origin: null },
  { binding: 'defineRecipeFeatures', origin: null },
  // plan-2695 P2: four deliberate additions in marker order, after the recorded base.
  { binding: 'defineIkPathVisualizerFeature', origin: null },
  { binding: 'defineAgvScannerFieldsFeature', origin: null },
  { binding: 'defineSnapFlipIconFeature', origin: null },
  { binding: 'defineDesWorkspaceFeature', origin: null },
  // plan-2709: Showcase activates the lazy Try this feature after the recorded base.
  { binding: 'defineTryThisFeature', origin: null },
  // plan-2737/2741: selection signals (gate hierarchy.selectionSignals) appended after the recorded base.
  { binding: 'defineSelectionSignalsFeature', origin: null },
  // plan-792 (d82733ad3): environment scene appended after the recorded base.
  { binding: 'defineEnvironmentSceneFeature', origin: null },
  // plan-2738 P2a: appended, development gates physics.interaction / input.keyBinding.
  { binding: 'definePhysicsInteractionFeature', origin: null },
  { binding: 'defineKeyBindingFeature', origin: null },
  // plan-2776: document presentation follows the existing declarations.
  { binding: 'defineGameViewFeature', origin: null },
  { binding: 'defineSelectOtherFeature', origin: null },
  { binding: 'defineAdaptiveQualityFeature', origin: null },
  // plan-2820: the welcome-arrival feature is appended after adaptive quality.
  { binding: 'defineWelcomeArrivalFeature', origin: null },
]);

describe('core index order = recorded hand order (D3)', () => {
  it('the generated index lists the base sequence 1:1', () => {
    const text = readFileSync(join(ROOT, CORE_INDEX_FILE), 'utf8');
    expect(parseCoreIndex(text).map(({ binding, origin }) => ({ binding, origin }))).toEqual(BASE_CORE_SEQUENCE);
  });

  it('running the index declares in that order, with the recorded origins', ({ onTestFinished }) => {
    // Include gated declarations when comparing calls with published statuses.
    vi.stubGlobal('__RV_RELEASED_GATES__', ['physics.interaction', 'input.keyBinding', 'hmi.gameView', 'selection.selectOther', 'visual.adaptiveQuality']);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    expect(CORE_FEATURES.map((e) => (typeof e === 'function' ? { binding: e.name, origin: null } : { binding: e[0].name, origin: e[1] })))
      .toEqual(BASE_CORE_SEQUENCE);
    const loader = new FeatureLoader(null);
    const define = loader.define.bind(loader);
    const origins: Array<[string, FeatureDefinition['origin']]> = [];
    loader.define = (def: FeatureDefinition) => {
      // Only declarations released for this build produce a status row.
      if (!def.gate || isReleased(def.gate)) origins.push([def.id, def.origin]);
      define(def);
    };
    for (const entry of CORE_FEATURES) {
      if (typeof entry === 'function') entry(loader);
      else entry[0](loader, entry[1]);
    }
    // The declaration order is the order the loader keeps (statuses follow the first define).
    expect(loader.statuses().map((s) => s.id)).toEqual(origins.map(([id]) => id));
    expect(Object.fromEntries(origins)).toMatchObject({ 'web-link': 'core', 'web-sound-event': 'core' });
  });
});

interface WorkspaceAdapter { register: () => Promise<void> }
interface WorkspaceViewer {
  features?: {
    recordStartup: (id: string, run: () => Promise<void>) => Promise<void>;
    logBootSummary: () => void;
  };
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

/** Execute the actual renderer output in memory. Only dynamic import expressions are replaced;
 * TypeScript erases the types, and the generated fetch/useFeature/await/error paths run unchanged.
 */
function workspaceRunner(
  source: string,
  importAdapter: (specifier: string) => Promise<WorkspaceAdapter>,
  error: (...args: unknown[]) => void,
): (viewer: WorkspaceViewer) => Promise<void> {
  const replaceImports: ts.TransformerFactory<ts.SourceFile> = (context) => {
    const visit: ts.Visitor = (node) => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        return context.factory.updateCallExpression(node, context.factory.createIdentifier('importAdapter'), undefined, node.arguments);
      }
      return ts.visitEachChild(node, visit, context);
    };
    return (file) => ts.visitNode(file, visit) as ts.SourceFile;
  };
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    transformers: { before: [replaceImports] },
  });
  const loaded = {} as { registerPrivatePlugins: (viewer: WorkspaceViewer) => Promise<void> };
  new Function('exports', 'importAdapter', 'console', outputText)(loaded, importAdapter, { error });
  return loaded.registerPrivatePlugins;
}

describe('load plan per output (9.5b)', () => {
  it('customer workspace: every adapter fetch starts before the first registration, registrations in manifest order', () => {
    const entries = [{ id: 'a', adapter: './features/a.register' }, { id: 'b', adapter: './features/b.register' }, { id: 'c', adapter: './features/c.register' }];
    const lines = renderCustomerWorkspacePlugins(entries).split('\n');
    const lastFetch = lines.map((l, i) => (/= early\(import\(/.test(l) ? i : -1)).reduce((a, b) => Math.max(a, b), -1);
    const firstCall = lines.findIndex((l) => l.includes('await useFeature('));
    expect(lastFetch).toBeGreaterThan(-1);
    expect(firstCall).toBeGreaterThan(lastFetch);
    expect(lines.filter((l) => l.includes('await useFeature(')).map((l) => /'([a-z]+)'/.exec(l)![1])).toEqual(['a', 'b', 'c']);
  });

  it.each([false, true])('customer workspace runs eager fetches, serial registrations and both failure paths (recordStartup=%s)', async (recordStartup) => {
    const ids = ['a', 'b', 'c', 'd'];
    const entries = ids.map((id) => ({ id, adapter: `./features/${id}.register` }));
    const imports = ids.map(() => deferred<WorkspaceAdapter>());
    const started = ids.map(() => deferred<void>());
    const finish = ids.map(() => deferred<void>());
    const log: string[] = [];
    let active = 0;
    let maxActive = 0;
    const importFailure = new Error('import b');
    const registerFailure = new Error('register c');
    const adapter = (i: number): WorkspaceAdapter => ({ register: async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      log.push(`register ${ids[i]} start`);
      started[i].resolve(undefined);
      await finish[i].promise;
      log.push(`register ${ids[i]} end`);
      active--;
      if (ids[i] === 'c') throw registerFailure;
    } });
    const error = vi.fn();
    const startup = vi.fn(async (_id: string, run: () => Promise<void>) => { await run(); });
    const summary = vi.fn();
    const viewer: WorkspaceViewer = recordStartup ? { features: { recordStartup: startup, logBootSummary: summary } } : {};
    const run = workspaceRunner(renderCustomerWorkspacePlugins(entries), (specifier) => {
      const i = entries.findIndex((entry) => entry.adapter === specifier);
      if (i < 0) throw new Error(`unexpected adapter: ${specifier}`);
      log.push(`import ${ids[i]}`);
      return imports[i].promise;
    }, error);
    const done = run(viewer);
    // Keep an early runner rejection handled until the assertions/cleanup await it.
    void done.catch(() => {});
    const awaitStart = (i: number) => Promise.race([
      started[i].promise,
      done.then(() => { throw new Error(`runner completed before registering ${ids[i]}`); }),
    ]);
    try {
      expect(log).toEqual(['import a', 'import b', 'import c', 'import d']);
      // Later imports settle first, including a rejected import while a is still pending.
      imports[3].resolve(adapter(3));
      imports[2].resolve(adapter(2));
      imports[1].reject(importFailure);
      await Promise.resolve();
      expect(log).toEqual(['import a', 'import b', 'import c', 'import d']);

      imports[0].resolve(adapter(0));
      await awaitStart(0);
      expect(log).toEqual(['import a', 'import b', 'import c', 'import d', 'register a start']);
      finish[0].resolve(undefined);
      await awaitStart(2);
      expect(log.slice(4)).toEqual(['register a start', 'register a end', 'register c start']);
      finish[2].resolve(undefined);
      await awaitStart(3);
      expect(log.slice(4)).toEqual(['register a start', 'register a end', 'register c start', 'register c end', 'register d start']);
      finish[3].resolve(undefined);
      await done;

      expect(log).toEqual([
        'import a', 'import b', 'import c', 'import d',
        'register a start', 'register a end', 'register c start', 'register c end', 'register d start', 'register d end',
      ]);
      expect(maxActive).toBe(1);
      expect(active).toBe(0);
      expect(error.mock.calls).toEqual([
        ['[private-plugins] feature "b" failed to register:', importFailure],
        ['[private-plugins] feature "c" failed to register:', registerFailure],
      ]);
      expect(startup.mock.calls.map(([id]) => id)).toEqual(recordStartup ? ids : []);
      expect(summary).toHaveBeenCalledTimes(recordStartup ? 1 : 0);
    } finally {
      // Release all gates even when an assertion fails, leaving no unfinished fake registration.
      imports.forEach((pending, i) => pending.resolve(adapter(i)));
      finish.forEach((pending) => pending.resolve(undefined));
      await done.catch(() => {});
    }
  });
});
