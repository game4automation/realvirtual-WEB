// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2673 F2/F3/F6 — the versioned seam surface (tests/fixtures/seam-surface.json).
 *
 * The surface plugins dock onto (PluginContext with inherited and augmented members and its
 * facades, UIPluginRegistry, FeatureLoader.define, CommandRegistry.register, and the named types
 * they take or return, depth 2) is read from the TypeScript checker by
 * scripts/lib/seam-surface.mjs and must equal the fixture. A change needs a higher `version` and an
 * appended `versions[]` entry; against the merge base versions[] and seams[] only grow, knownGaps[]
 * and legacySeams[] only shrink. Every registration point the scanner finds is classified in
 * seams[], legacySeams[] or notSeams[], and every listed one still exists (both directions).
 *
 * Intended change: raise "version", append versions[] {version, plan, approvedBy, reason, date},
 * then `node scripts/seam-surface.mjs --write`. Builds one TypeScript program — long timeout.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  checkCompleteness, checkFixture, compareWithBase, fixtureAtMergeBase, fixtureText, guard, readSeamSurface,
  scanRegistrationPoints, scanSource, surfaceDiff, uncoveredSeamHits, writeRefusal,
  type GeneratedSeamSurface, type ScanResult, type SeamFixture,
} from '../scripts/lib/seam-surface.mjs';
import FIXTURE_JSON from './fixtures/seam-surface.json';

const ROOT = resolve(__dirname, '..');
const FIXTURE = FIXTURE_JSON as unknown as SeamFixture;
const SLOW = 600_000;
const HAS_GIT = (() => { try { execFileSync('git', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const clone = <T>(v: T): T => structuredClone(v);

describe('seam surface (plan-2673)', () => {
  let generated: GeneratedSeamSurface;
  let scan: ScanResult;
  beforeAll(() => {
    generated = readSeamSurface(ROOT);
    scan = scanRegistrationPoints(ROOT);
  }, SLOW);

  // Shared by the real guard and export/broken-git counterexamples; never gated on HAS_GIT.
  const runGuard = (base = fixtureAtMergeBase(ROOT)) => {
    const notes: string[] = [];
    const v = guard({ root: ROOT, fixture: FIXTURE, generated, scan, base, onNote: (n) => notes.push(n) });
    for (const note of notes) console.warn(`note: ${note}`);
    return { v, notes };
  };

  // ---- 9.1: the real surface ------------------------------------------------------------------
  it('the generated surface equals the fixture (rewrite with a version bump when intended)', () => {
    expect(generated.typescript).toBe(FIXTURE.typescript);
    expect(surfaceDiff(FIXTURE.surface, generated.surface)).toEqual([]);
    expect(generated.anyEntries).toEqual(FIXTURE.anyEntries);
  });

  it('reads a real surface: inherited (stage) and augmented (multiuserLeaderHost) members of PluginContext', () => {
    const ctx = generated.surface.members.PluginContext;
    expect(ctx.length).toBeGreaterThan(60);
    expect(ctx.some((m) => /^readonly multiuserLeaderHost: /.test(m)), 'augmentation of rv-mu-plugin-context.ts').toBe(true);
    expect(ctx.some((m) => /^readonly stage\?: /.test(m)), 'inherited from StageRecordCapabilities').toBe(true);
    expect(generated.surface.members.FeatureLoader).toEqual(['method define: (def: FeatureDefinition) => void']);
    for (const t of ['FeatureDefinition', 'CommandDescriptor', 'UISlotEntry', 'SceneFacade', 'SimLoopFacade']) {
      expect(generated.surface.types[t]?.length, t).toBeGreaterThan(0);
    }
  });

  it('the hand-kept parts are well formed (journal, profiles, contract tests both ways, gaps)', () => {
    expect(checkFixture(FIXTURE, { root: ROOT })).toEqual([]);
  });

  it('every registration point is classified and every classified one still exists (both directions)', () => {
    expect(checkCompleteness(FIXTURE, scan, { root: ROOT })).toEqual([]);
  });

  it('the full guard always runs, including export trees and hosts without git (fail closed)', () => {
    expect(runGuard().v).toEqual([]);
  });

  it('the real guard path permits no-repo with a visible note but rejects a .git without a usable binary', () => {
    const dir = mkdtempSync(join(tmpdir(), 'seam-real-guard-'));
    try {
      const exported = fixtureAtMergeBase(dir, { git: 'git-binary-that-does-not-exist' });
      expect(exported.status).toBe('no-repo');
      const { v, notes } = runGuard(exported);
      expect(v).toEqual([]);
      expect(notes.join('\n')).toContain('merge-base comparison of tests/fixtures/seam-surface.json skipped');
      writeFileSync(join(dir, '.git'), 'gitdir: missing-history\n');
      const broken = fixtureAtMergeBase(dir, { git: 'git-binary-that-does-not-exist' });
      expect(broken.status).toBe('git-unavailable');
      expect(runGuard(broken).v.join('\n')).toContain('the guard fails closed');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // ---- 9.1: synthetic surfaces and journal -----------------------------------------------------
  describe('version and journal rules', () => {
    const changed = (): SeamFixture => {
      const f = clone(FIXTURE);
      f.surface!.members.PluginContext = [...f.surface!.members.PluginContext, 'method registerGizmoShape: (kind: string) => () => void'];
      return f;
    };
    const bumped = (f: SeamFixture): SeamFixture => ({
      ...f, version: FIXTURE.version + 1,
      versions: [...f.versions, { version: FIXTURE.version + 1, plan: 'plan-test', reason: 'test', date: '2026-12-06', approvedBy: 'test' }],
    });

    it('a changed surface at the same version is refused ("changed without a version bump"); with bump and journal entry it is ok', () => {
      const cur = changed();
      expect(compareWithBase(FIXTURE, cur).join('\n')).toContain('changed without a version bump');
      const refusal = writeRefusal(FIXTURE, FIXTURE, { ...generated, surface: cur.surface! });
      expect(refusal).toContain('seam surface changed without a version bump');
      expect(refusal).toContain('registerGizmoShape');
      const ok = bumped(cur);
      expect(compareWithBase(FIXTURE, ok)).toEqual([]);
      expect(checkFixture(ok, { root: ROOT })).toEqual([]);
      expect(writeRefusal(FIXTURE, bumped(clone(FIXTURE)), { ...generated, surface: cur.surface! })).toBeNull();
    });

    it('versions[] only appends: a removed or edited entry, or a lowered version, is red', () => {
      const base = bumped(clone(FIXTURE));
      const dropped = { ...clone(base), versions: base.versions.slice(0, -1), version: FIXTURE.version };
      expect(compareWithBase(base, dropped).join('\n')).toMatch(/version fell|other than by appending/);
      const edited = clone(base);
      edited.versions[0].reason = 'rewritten';
      expect(compareWithBase(base, edited).join('\n')).toContain('other than by appending');
      const head = clone(FIXTURE);
      head.version = FIXTURE.version + 1;
      expect(checkFixture(head, { root: ROOT }).join('\n')).toContain('is not the journal head');
    });

    it('knownGaps[] and legacySeams[] only shrink, seams[] only grows (a removal needs a journal entry naming it)', () => {
      const moreGaps = clone(FIXTURE);
      moreGaps.knownGaps.push({ seam: 'commands', case: 'new-gap', today: 'x', closedBy: 'y' });
      expect(compareWithBase(FIXTURE, moreGaps).join('\n')).toContain('knownGap commands/new-gap is new');
      const moreLegacy = clone(FIXTURE);
      moreLegacy.legacySeams.push({ id: 'new-legacy', entry: 'x', takenUpBy: 'y', hits: [] });
      expect(compareWithBase(FIXTURE, moreLegacy).join('\n')).toContain('legacySeam new-legacy is new');
      const fewer = clone(FIXTURE);
      fewer.knownGaps.pop();
      fewer.legacySeams.pop();
      expect(compareWithBase(FIXTURE, fewer)).toEqual([]);
      const lostSeam = clone(FIXTURE);
      lostSeam.seams = lostSeam.seams.filter((s) => s.id !== 'commands');
      expect(compareWithBase(FIXTURE, lostSeam).join('\n')).toContain('seam commands was removed');
      const named = bumped(lostSeam);
      named.versions[named.versions.length - 1].reason = 'seam commands replaced by …';
      expect(compareWithBase(FIXTURE, named).join('\n')).not.toContain('seam commands was removed');
    });

    it('profiles: a missing field and an unlisted contract test file are red', () => {
      const f = clone(FIXTURE);
      delete (f.seams[0] as Partial<SeamFixture['seams'][0]>).release;
      expect(checkFixture(f, { root: ROOT }).join('\n')).toContain('has no profile field release');
      const extra = checkFixture(FIXTURE, { root: ROOT, contractTests: [...FIXTURE.seams.map((s) => s.contractTest), 'tests/seam-contract-orphan.node.test.ts'] });
      expect(extra.join('\n')).toContain('seam-contract-orphan.node.test.ts is not the contractTest of any seam');
    });

    // contract-plugins 11 (post-impl finding 11, 06.12.): a profiled seam's registration API is
    // versioned. A seam added to seams[] without its SEAM_TARGET used to pass unnoticed.
    it('every registration of a profiled seam is covered by a surface target', () => {
      expect(uncoveredSeamHits(FIXTURE.seams)).toEqual([]);
      const withFn = clone(FIXTURE);
      withFn.seams.push({ ...withFn.seams[0], id: 'new-fn-seam', contractTest: withFn.seams[0].contractTest,
        hits: ['fn:src/core/hmi/rv-new-registry.ts#registerNewThing'] });
      expect(uncoveredSeamHits(withFn.seams).join('\n')).toContain('registration fn:src/core/hmi/rv-new-registry.ts#registerNewThing is not in the versioned surface');
      expect(checkFixture(withFn).join('\n')).toContain('new-fn-seam');
      const covered = [{ name: 'registerNewThing', module: 'src/core/hmi/rv-new-registry.ts', symbol: 'registerNewThing' }];
      expect(uncoveredSeamHits([withFn.seams.at(-1)!], covered)).toEqual([]);
      // A class target restricted to other members does not cover an unlisted method.
      const method = [{ ...withFn.seams[0], id: 'm', hits: ['method:src/core/hmi/rv-command-registry.ts#CommandRegistry.unregister'] }];
      expect(uncoveredSeamHits(method).join('\n')).toContain('CommandRegistry.unregister is not in the versioned surface');
      expect(uncoveredSeamHits([{ ...method[0], hits: ['register-without-form'] }]).join('\n')).toContain('has no fn:/method: form');
    });

    it('existing legacy IDs cannot gain hits or anchors, but may shrink and change the closing plan', () => {
      const extraHit = clone(FIXTURE);
      extraHit.legacySeams.find((l) => l.id === 'hover-menu')!.hits!.push('fn:src/core/new.ts#registerNew');
      expect(compareWithBase(FIXTURE, extraHit).join('\n')).toContain('legacySeam hover-menu has new hits entry');
      const extraAnchor = clone(FIXTURE);
      const legacy = extraAnchor.legacySeams.find((l) => l.id === 'hover-menu')!;
      legacy.anchors = [...(legacy.anchors ?? []), { file: 'src/core/new.ts', symbol: 'registerNew' }];
      expect(compareWithBase(FIXTURE, extraAnchor).join('\n')).toContain('legacySeam hover-menu has new anchors entry');
      const smaller = clone(FIXTURE);
      for (const l of smaller.legacySeams) {
        l.hits = l.hits?.slice(1);
        l.anchors = l.anchors?.slice(1);
        l.takenUpBy = 'plan-closing-part';
      }
      expect(compareWithBase(FIXTURE, smaller)).toEqual([]);
      const changedAnchor = clone(FIXTURE);
      changedAnchor.legacySeams.find((l) => l.anchors?.length)!.anchors![0].symbol += 'New';
      expect(compareWithBase(FIXTURE, changedAnchor).join('\n')).toContain('has new anchors entry');
    });
  });

  // ---- 9.1: named types resolved with their fields (synthetic TS sources) ----------------------
  it('a field change inside a named argument type is a surface diff while the method signature stays', () => {
    const dir = mkdtempSync(join(tmpdir(), 'seam-surface-ts-'));
    try {
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' } }));
      const source = (labelType: string) => `export interface DefinitionX { id: string; label: ${labelType} }\nexport class LoaderX { define(def: DefinitionX): void { void def; } }\n`;
      const read = () => readSeamSurface(dir, { targets: [{ name: 'LoaderX', module: 'src/defs.ts', symbol: 'LoaderX', members: ['define'] }], extraRoots: [], tsRoot: ROOT });
      writeFileSync(join(dir, 'src/defs.ts'), source('string'));
      const before = read();
      writeFileSync(join(dir, 'src/defs.ts'), source('number'));
      const after = read();
      expect(after.surface.members).toEqual(before.surface.members);
      expect(before.surface.types.DefinitionX).toContain('property label: string');
      expect(surfaceDiff(before.surface, after.surface)).toEqual(['+ type DefinitionX  property label: number', '- type DefinitionX  property label: string']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, SLOW);

  const LOADER_TARGET = [{ name: 'Loader', module: 'src/defs.ts', symbol: 'Loader', members: ['define'] }];
  function synthetic(body: (read: (source: string) => GeneratedSeamSurface, dir: string) => void, targets: { name: string; module: string; symbol: string; members?: string[] }[] = LOADER_TARGET) {
    const dir = mkdtempSync(join(tmpdir(), 'seam-signatures-'));
    try {
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' } }));
      body((source) => {
        writeFileSync(join(dir, 'src/defs.ts'), source);
        return readSeamSurface(dir, { targets, extraRoots: [], tsRoot: ROOT });
      }, dir);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }

  // 06.12.: a unique-symbol brand printed as __@brand@12623 and shifted to @12628 after an
  // unrelated landing. The surface must not depend on checker-internal symbol ids.
  it('a unique-symbol member is stable when unrelated declarations shift checker ids', () => {
    synthetic((read) => {
      const source = (pad: string) => `${pad}
        declare const brand: unique symbol;
        export interface Def { readonly [brand]: true; name: string }
        export class Loader { define(def: Def): void {} }`;
      const before = read(source(''));
      const after = read(source(Array.from({ length: 40 }, (_, i) => `declare const pad${i}: unique symbol;`).join('\n')));
      const lines = Object.values(before.surface.types).flat().join('\n');
      expect(lines).toContain('[unique brand]');
      expect(lines).not.toMatch(/__@\w+@\d+/);
      expect(after.surface).toEqual(before.surface);
    });
  }, SLOW);

  it('an imported alias inside a normalized union remains tracked (FeatureDefinition.origin / PluginOrigin)', () => {
    synthetic((read, dir) => {
      const source = `import type { Kind } from './kind';
        export interface Def { origin: Kind | "community" }
        export class Loader { define(def: Def): void {} }`;
      writeFileSync(join(dir, 'src/kind.ts'), 'export type Kind = "core" | "pro";');
      const before = read(source);
      writeFileSync(join(dir, 'src/kind.ts'), 'export type Kind = "core" | "pro" | "partner";');
      const after = read(source);
      expect(before.surface.types.Kind).toEqual(['= "core" | "pro"']);
      expect(after.surface.members).toEqual(before.surface.members);
      expect(surfaceDiff(before.surface, after.surface).join('\n')).toContain('+ type Kind  = "core" | "pro" | "partner"');
    });
    expect(generated.surface.types.PluginOrigin?.length).toBeGreaterThan(0);
  }, SLOW);

  it.each([
    ['call', '(value: VALUE): void'],
    ['construct', 'new (value: VALUE): object'],
    ['index-value', '[key: string]: VALUE'],
    ['index-key', '[key: VALUE]: string'],
  ])('%s signature mutations change the surface', (_kind, signature) => {
    synthetic((read) => {
      const source = (value: string) => `export interface Def { ${signature.replace('VALUE', value)} }
        export class Loader { define(def: Def): void {} }`;
      const before = read(source('string'));
      const after = read(source('number'));
      expect(before.surface.types.Def.length).toBeGreaterThan(0);
      expect(after.surface.members).toEqual(before.surface.members);
      const diff = surfaceDiff(before.surface, after.surface).join('\n');
      expect(diff).toContain('+ type Def');
      expect(diff).toContain('- type Def');
      expect(diff).toContain('number');
      expect(diff).toContain('string');
    });
  }, SLOW);

  it.each([
    ['call', '(value: Input): Output'],
    ['construct', 'new (value: Input): Output'],
    ['index', '[key: string]: Output'],
  ])('%s signatures expand named argument/return types to depth 2', (kind, signature) => {
    synthetic((read) => {
      const source = (value: string) => `export interface Input { argument: ${value} }
        export interface TooDeep { ignored: string }
        export interface Output { result: ${value}; deep: TooDeep }
        export interface Def { ${signature} }
        export class Loader { define(def: Def): void {} }`;
      const before = read(source('string'));
      const after = read(source('number'));
      expect(before.surface.types.Output).toContain('property result: string');
      expect(after.surface.types.Output).toContain('property result: number');
      if (kind !== 'index') {
        expect(before.surface.types.Input).toContain('property argument: string');
        expect(after.surface.types.Input).toContain('property argument: number');
      }
      expect(after.surface.types.TooDeep).toBeUndefined();
      expect(surfaceDiff(before.surface, after.surface).join('\n')).toContain('+ type Output  property result: number');
    });
  }, SLOW);

  // plan-2665 P3 (9b review): a registration FUNCTION target. getDeclaredTypeOfSymbol is empty for a function
  // symbol; the surface must carry its call signature and expand the named spec type, and a spec field change must diff.
  it('a function target carries its call signature and its named argument type', () => {
    synthetic((read) => {
      const source = (field: string) => `export interface Spec { id: ${field} }
        export function registerThing(spec: Spec): () => void { void spec; return () => {}; }`;
      const before = read(source('string'));
      const after = read(source('number'));
      expect(before.surface.members.registerThing.join('\n')).toMatch(/call: .*\(spec: Spec\)/);
      expect(before.surface.types.Spec).toContain('property id: string');
      expect(after.surface.members).toEqual(before.surface.members);
      expect(surfaceDiff(before.surface, after.surface).join('\n')).toContain('+ type Spec  property id: number');
    }, [{ name: 'registerThing', module: 'src/defs.ts', symbol: 'registerThing' }]);
  }, SLOW);

  // ---- 9.1: scanner completeness --------------------------------------------------------------
  it('the scanner finds a new registerFoo function and a new *Registry.register method; unclassified is red', () => {
    const hits = scanSource('export function registerFoo(entry: { id: string }) { void entry; }\nexport class FooRegistry { register(e: unknown) { void e; } private addHidden() {} }\n', 'src/core/foo.ts');
    expect(hits).toEqual(['fn:src/core/foo.ts#registerFoo', 'method:src/core/foo.ts#FooRegistry.register']);
    const v = checkCompleteness(FIXTURE, { ...scan, hits: [...scan.hits, ...hits] }, { root: ROOT });
    expect(v.join('\n')).toContain('unclassified registration point fn:src/core/foo.ts#registerFoo');
    expect(v.join('\n')).toContain('unclassified registration point method:src/core/foo.ts#FooRegistry.register');
  });

  it('a classified hit the scanner no longer finds is red (private hits only when the private tree was scanned)', () => {
    const gone = scan.hits.find((h) => h.startsWith('fn:src/'))!;
    expect(checkCompleteness(FIXTURE, { ...scan, hits: scan.hits.filter((h) => h !== gone) }, { root: ROOT }).join('\n')).toContain(`lists ${gone}, which the scanner no longer finds`);
    const publicOnly = { hits: scan.hits.filter((h) => !/:private:/.test(h) && !h.startsWith('surface:')), privateScanned: false, surfacesScanned: false };
    expect(checkCompleteness(FIXTURE, publicOnly, { root: ROOT, privateDir: null })).toEqual([]);
  });

  it.each([
    ['export list', 'function registerFoo() {}; export { registerFoo };', 'fn:src/core/new.ts#registerFoo'],
    ['export alias', 'const impl = () => {}; export { impl as registerFoo };', 'fn:src/core/new.ts#registerFoo'],
    ['referenced property', 'function registerImpl() {}; const FooRegistry = { register: registerImpl };', 'method:src/core/new.ts#FooRegistry.register'],
    ['shorthand property', 'const register = () => {}; const FooRegistry = { register };', 'method:src/core/new.ts#FooRegistry.register'],
  ])('scanner: %s cannot bypass classification', (_form, source, hit) => {
    const hits = scanSource(source, 'src/core/new.ts');
    expect(hits).toEqual([hit]);
    expect(checkCompleteness(FIXTURE, { ...scan, hits: [...scan.hits, ...hits] }, { root: ROOT }).join('\n')).toContain(`unclassified registration point ${hit}`);
  });

  it('CLI --write in an export tree skips historical version comparison but checks the local journal', () => {
    const dir = mkdtempSync(join(tmpdir(), 'seam-cli-export-'));
    try {
      const source = (label: string) => `export interface FeatureDefinition { label: ${label} }
        export class FeatureLoader { define(def: FeatureDefinition): void {} }`;
      const files: Record<string, string> = {
        'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022', module: 'ESNext', moduleResolution: 'bundler' } }),
        'src/core/engine/rv-robot-point-kinds.ts': 'export class PointEditKindRegistry { register(adapter: { kind: string }, owner: string): () => void { return () => {}; } }',
        'src/core/rv-plugin-context.ts': 'export interface PluginContext {}',
        'src/core/rv-ui-registry.ts': 'export interface UIPluginRegistry {}',
        'src/core/rv-feature-loader.ts': source('string'),
        'src/core/hmi/rv-command-registry.ts': 'export class CommandRegistry { register(def: string): void {} }',
        'src/core/hmi/tooltip/tooltip-registry.ts': 'export class TooltipContentRegistry { registerNodeClaim(id: string, test: (node: object) => boolean) { return () => {}; } }',
        'src/core/multiuser/rv-mu-plugin-context.ts': 'export {};',
        // plan-2665 P3: one stub per SEAM_TARGETS module (the function targets of inspector-component-groups).
        'src/core/hmi/rv-inspector-component-group-registry.ts': 'export function registerInspectorComponentGroup(spec: { id: string }): () => void { void spec; return () => {}; }\nexport function registerInspectorComponentGroupMember(spec: { id: string }): () => void { void spec; return () => {}; }',
        // plan-2700 P1: the function target of dev-menu-sections.
        'src/core/hmi/dev-menu-sections.ts': 'export function registerDevMenuSection(section: { id: string }, owner: string): () => void { void section; void owner; return () => {}; }',
        // plan-2852: the targets of app-profile and the module contract of the model plugin manager.
        'src/core/rv-app-profile.ts': 'export interface AppProfile { readonly lockMode?: string }; export function applyAppProfile(owner: string, profile: AppProfile, identity: object): () => void { return () => {}; }',
        'src/core/rv-model-plugin-manager.ts': 'export interface ModelPluginModule { registerModelPlugins(viewer: object): void }',
        'src/core/hmi/hierarchy-sections.ts': 'export function registerHierarchySection(viewer: object, section: { id: string }, owner: string): () => void { return () => {}; }',
      };
      for (const [file, text] of Object.entries(files)) {
        mkdirSync(resolve(dir, file, '..'), { recursive: true });
        writeFileSync(join(dir, file), text);
      }
      mkdirSync(join(dir, 'tests/fixtures'), { recursive: true });
      const path = join(dir, 'tests/fixtures/seam-surface.json');
      const before = readSeamSurface(dir);
      const local: SeamFixture = {
        version: 2, versions: [
          { version: 1, plan: 'p', reason: 'initial', date: '2026-12-06', approvedBy: 'test' },
          { version: 2, plan: 'p', reason: 'label type changed', date: '2026-12-06', approvedBy: 'test' },
        ], seams: [], knownGaps: [], legacySeams: [], notSeams: [],
      };
      writeFileSync(path, fixtureText(local, before));
      writeFileSync(join(dir, 'src/core/rv-feature-loader.ts'), source('number'));
      const cli = pathToFileURL(resolve(ROOT, 'scripts/seam-surface.mjs')).href;
      const invoke = () => execFileSync(process.execPath, ['--input-type=module', '-e',
        `import { main } from ${JSON.stringify(cli)}; process.exitCode = main(${JSON.stringify({ root: dir, args: ['--write'] })});`],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      expect(invoke()).toContain('historical version comparison skipped; local journal structure still checked');
      const written = JSON.parse(readFileSync(path, 'utf8')) as SeamFixture;
      expect(written.surface!.types.FeatureDefinition).toContain('property label: number');
      expect(written.version).toBe(2);
      expect(written.versions).toEqual(local.versions);
      // Repeating --write is allowed without historical data, while malformed journals still fail.
      expect(invoke()).toContain('wrote tests/fixtures/seam-surface.json');
      writeFileSync(path, fixtureText({ ...written, versions: [] }, before));
      const invalid = readFileSync(path, 'utf8');
      let failed: { status?: number; stderr?: string | Buffer } | undefined;
      try { invoke(); } catch (error) { failed = error as { status: number; stderr: string | Buffer }; }
      expect(failed?.status).toBe(1);
      expect(String(failed?.stderr)).toContain('versions[] is empty');
      expect(readFileSync(path, 'utf8')).toBe(invalid);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, SLOW);

  // ---- 9.1: merge base, first landing, export tree, fail closed --------------------------------
  describe.skipIf(!HAS_GIT)('merge base (temp git repos)', () => {
    const dirs: string[] = [];
    afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture',
      '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const REL = 'tests/fixtures/seam-surface.json';
    function repo(first: SeamFixture | null) {
      const dir = mkdtempSync(join(tmpdir(), 'seam-surface-git-'));
      dirs.push(dir);
      git(dir, 'init', '-q');
      git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/side');
      mkdirSync(join(dir, 'tests/fixtures'), { recursive: true });
      const commit = (f: SeamFixture | null) => {
        if (f) writeFileSync(join(dir, REL), JSON.stringify(f));
        else writeFileSync(join(dir, 'README'), 'no fixture yet\n');
        git(dir, 'add', '-A');
        git(dir, 'commit', '-q', '--allow-empty', '-m', 'fixture');
        return git(dir, 'rev-parse', 'HEAD');
      };
      const base = commit(first);
      git(dir, 'update-ref', 'refs/remotes/origin/main', base);
      return { dir, commit, base };
    }
    const run = (base: ReturnType<typeof fixtureAtMergeBase>) => {
      const notes: string[] = [];
      const v = guard({ root: ROOT, fixture: FIXTURE, generated, scan, base, onNote: (n) => notes.push(n) });
      return { v, notes };
    };

    it('first landing (no fixture at the merge base): the base is empty and the guard is green', () => {
      const r = repo(null);
      r.commit(FIXTURE);
      const at = fixtureAtMergeBase(r.dir);
      expect(at.status, at.error).toBe('absent');
      expect(run(at).v).toEqual([]);
    }, SLOW);

    it('a journal rolled back against the merge base is red', () => {
      const next = FIXTURE.version + 1;
      const withV2: SeamFixture = { ...clone(FIXTURE), version: next, versions: [...FIXTURE.versions, { version: next, plan: 'p', reason: 'r', date: '2026-12-06', approvedBy: 'a' }] };
      const r = repo(withV2);
      r.commit(FIXTURE);
      const at = fixtureAtMergeBase(r.dir);
      expect(at.status, at.error).toBe('ok');
      expect(run(at).v.join('\n')).toContain(`version fell from ${next} to ${FIXTURE.version}`);
    }, SLOW);

    it('no .git (export tree): only the historical comparison is skipped, with a note; the rest runs and is green', () => {
      const exported = mkdtempSync(join(tmpdir(), 'seam-surface-export-'));
      dirs.push(exported);
      const at = fixtureAtMergeBase(exported);
      expect(at).toEqual({ status: 'no-repo' });
      const { v, notes } = run(at);
      expect(v).toEqual([]);
      expect(notes.join('\n')).toContain('merge-base comparison of tests/fixtures/seam-surface.json skipped');
      // The other checks still run: a broken journal is red without git as well.
      const broken = guard({ root: ROOT, fixture: { ...clone(FIXTURE), versions: [] }, generated, scan, base: at });
      expect(broken.join('\n')).toContain('versions[] is empty');
    }, SLOW);

    it('a .git with unusable history (no main ref, missing git binary) fails closed', () => {
      const bare = mkdtempSync(join(tmpdir(), 'seam-surface-nomain-'));
      dirs.push(bare);
      git(bare, 'init', '-q');
      writeFileSync(join(bare, 'README'), 'x\n');
      git(bare, 'add', '-A');
      git(bare, 'commit', '-q', '-m', 'x');
      const noMain = fixtureAtMergeBase(bare);
      expect(['error', 'git-unavailable']).toContain(noMain.status);
      expect(run(noMain).v.join('\n')).toContain('the guard fails closed');
      const r = repo(FIXTURE);
      const noBinary = fixtureAtMergeBase(r.dir, { git: 'git-binary-that-does-not-exist' });
      expect(noBinary.status).toBe('git-unavailable');
      expect(run(noBinary).v.join('\n')).toContain('the guard fails closed');
    }, SLOW);
  });
});
