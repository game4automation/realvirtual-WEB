// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * bunny-deploy.node.test.ts — Node-environment parity tests for the
 * Unity-independent Bunny CDN deploy CLI (`scripts/_bunny-lib.mjs`).
 *
 * These tests fixate behavioral parity with the Unity C# tooling
 * (BunnyCdnUploader.cs + WebViewerToolbar.cs): URL/segment encoding, diff +
 * always-upload rules, name sanitization, private staging, MIME/headers/retry,
 * config fail-fast, region normalization, build-env mode, purge condition,
 * recursive listing + index, dry-run, and force.
 *
 * Runner: `npm run test:node` (vitest.node.config.ts, environment: node).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  cpSync, mkdtempSync, writeFileSync, mkdirSync, existsSync, readFileSync, rmSync, readdirSync, statSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';

import {
  buildUploadUrl,
  selectFilesToUpload,
  sanitizeDemoName,
  stageHostedProject,
  BunnyClient,
  loadConfig,
  normalizeRegion,
  buildEnvForMode,
  buildRemoteIndex,
  mimeType,
  ALWAYS_UPLOAD_FILES,
  isAlwaysUploadFile,
  applyPublicModelAllowlist,
  publicDemoModelAllowlist,
  publicDemoManifestMisses,
  PUBLIC_MODEL_PREFIX,
  applyPublicScenePruning,
  PUBLIC_TEST_SCENE_PREFIX,
  injectSeoTags,
  injectShareIntoSettings,
  injectTermsOnFirstActionIntoSettings,
  injectNoindex,
  writeSeoArtifacts,
  SEO_CANONICAL_PATH,
  collectLocalFiles,
} from '../scripts/_bunny-lib.mjs';
import { demoUploadRank, DEMO_MANAGED_TOP_LEVEL } from '../scripts/_demo-projects.mjs';
import { glbWithNodeExtras } from './fixtures/library-trim/library-trim-fixture';
// @ts-expect-error — deploy-script exports are intentionally outside the declared partner surface.
import { probeDemoProjects } from '../scripts/bunny-deploy.mjs';
// @ts-expect-error — plain JS Node module, no type declarations by design.
import { generateFragmentSecret, isEncryptedEnvelope, decryptGlb } from '../scripts/lib/rv-crypto.mjs';
import { assertManifestResolves } from './helpers/assert-manifest-resolves';
import { uploadDirectory, stageAndBuild, generateDemoFeatures, createTimings, assertDevFastAllowed } from '../scripts/bunny-deploy.mjs';
// @ts-expect-error — plan-487 helpers are not part of the declared module surface.
import { deployPublic, fastBuildForPublicTarget, runWithConcurrency, publishLockName, reportThirdPartyNotices } from '../scripts/bunny-deploy.mjs';
import { DEPLOY_PHASES, DEPLOY_PHASE_FILENAME, deployPhaseFilePath, reportDeployPhase } from '../scripts/bunny-deploy.mjs';
import { stageFilteredSourceTree, runBuild, CORE_GENERATED_FILES } from '../scripts/_workspace-lib.mjs';
// @ts-expect-error — plain JS Node module, no type declarations by design (plan-488).
import { acquirePublishLock } from '../scripts/rv-publish-lock.mjs';
import { randomBytes } from 'node:crypto';
import { sha256Buffer } from '../scripts/lib/rv-hash.mjs';
import { execFileSync } from 'node:child_process';
import { createDemoDeployFixture, reply, type FetchReply } from './helpers/demo-deploy-fixture';

// ─── 9.1 buildUploadUrl ──────────────────────────────────────────────────

describe('buildUploadUrl', () => {
  it('encodes each path segment, keeps slashes', () => {
    const url = buildUploadUrl('storage.bunnycdn.com', 'rv-zone', 'demo/My Model.glb');
    expect(url).toBe('https://storage.bunnycdn.com/rv-zone/demo/My%20Model.glb');
  });
});

// ─── 9.2 diff selection ──────────────────────────────────────────────────

describe('diff selection', () => {
  it('skips same-size files but forces always-upload files', () => {
    const local = [
      { rel: 'assets/index-abc.js', size: 100 },
      { rel: 'index.html', size: 50 },
      { rel: 'settings.json', size: 20 },
      { rel: 'models/machine.glb', size: 999 },
    ];
    const remote = new Map([
      ['assets/index-abc.js', 100],
      ['index.html', 50],
      ['settings.json', 20],
      ['models/machine.glb', 999],
    ]);
    const sel = selectFilesToUpload(local, remote, { force: false });
    const rels = sel.map((f: { rel: string }) => f.rel).sort();
    expect(rels).toEqual(['index.html', 'settings.json']); // js + glb unchanged
  });

  it('always-upload set covers settings/models/manifest json', () => {
    expect(ALWAYS_UPLOAD_FILES.has('settings.json')).toBe(true);
    expect(ALWAYS_UPLOAD_FILES.has('models.json')).toBe(true);
    expect(ALWAYS_UPLOAD_FILES.has('manifest.json')).toBe(true);
  });

  it('alwaysUploadGlbs=true selects same-size GLBs (encrypted deploys)', () => {
    // Encrypted RVE1 envelopes change bytes but not size on a password change —
    // the size diff must never skip them.
    const local = [
      { rel: 'assets/index-abc.js', size: 100 },
      { rel: 'models/machine.glb', size: 999 },
    ];
    const remote = new Map([
      ['assets/index-abc.js', 100],
      ['models/machine.glb', 999],
    ]);
    const sel = selectFilesToUpload(local, remote, { force: false, alwaysUploadGlbs: true });
    expect(sel.map((f: { rel: string }) => f.rel)).toEqual(['models/machine.glb']);
  });

  it('force=true selects everything (diff skipped)', () => {
    const local = [
      { rel: 'assets/index-abc.js', size: 100 },
      { rel: 'models/machine.glb', size: 999 },
    ];
    const remote = new Map([
      ['assets/index-abc.js', 100],
      ['models/machine.glb', 999],
    ]);
    const sel = selectFilesToUpload(local, remote, { force: true });
    expect(sel.length).toBe(2);
  });
});

// ─── 9.3 sanitizeDemoName ────────────────────────────────────────────────

describe('sanitizeDemoName', () => {
  it('lowercases, replaces invalid chars, collapses + trims dashes', () => {
    expect(sanitizeDemoName('Kunde XY / Linie #2')).toBe('kunde-xy-linie-2');
  });
  it('caps at 60 chars', () => {
    expect(sanitizeDemoName('a'.repeat(80)).length).toBe(60);
  });
  // R13 edge cases
  it('empty input falls back to "demo"', () => {
    expect(sanitizeDemoName('')).toBe('demo');
    expect(sanitizeDemoName(null)).toBe('demo');
    expect(sanitizeDemoName('###')).toBe('demo'); // all invalid → empty → "demo"
  });
  it('trims leading and trailing dashes', () => {
    expect(sanitizeDemoName('-abc-')).toBe('abc');
    expect(sanitizeDemoName('  -Kunde-  ')).toBe('kunde');
  });
});

// ─── 9.4 stageHostedProject (plan-759) ──────────────────────────────────

describe('stageHostedProject', () => {
  let work: string;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'rvdep-')); });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  it('produces correct staging contents', async () => {
    const dist = join(work, 'dist');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<html></html>');
    writeFileSync(join(dist, 'assets', 'demo.glb'), 'PUBLIC'); // must be dropped
    writeFileSync(join(dist, 'assets', 'index-abc.js'), 'JS');  // must be kept
    const proj = join(work, 'projects', 'kunde-xy');
    mkdirSync(join(proj, 'models'), { recursive: true });
    writeFileSync(join(proj, 'models', 'machine.glb'), 'CUSTOMER');
    writeFileSync(join(proj, 'project.json'),
      JSON.stringify({ name: 'Kunde XY', code: 'deadbeef', settings: { defaultModel: 'machine.glb' }, documents: [{ id: 'machine', path: 'models/machine.glb' }] }));

    const staging = await stageHostedProject({ distDir: dist, projectDir: proj });
    try {
      expect(existsSync(join(staging, 'index.html'))).toBe(true);
      expect(existsSync(join(staging, 'assets', 'demo.glb'))).toBe(false);   // public glb removed
      expect(existsSync(join(staging, 'assets', 'index-abc.js'))).toBe(true); // other assets kept
      expect(existsSync(join(staging, 'p', 'models', 'machine.glb'))).toBe(true); // customer glb, own path
      expect(existsSync(join(staging, 'p', 'project.json'))).toBe(true);       // the manifest travels
      expect(existsSync(join(staging, 'models.json'))).toBe(false);            // no catalogue any more
      const settings = JSON.parse(readFileSync(join(staging, 'settings.json'), 'utf8'));
      expect(settings.projectUrl).toBe('p/');
      expect(settings.projectAssetsPath).toBe('p/');
      expect(settings.defaultModel).toBeUndefined(); // D14: the root is the dashboard
      // Customer deploys never carry analytics
      expect(settings.analytics.googleAnalyticsId).toBe('');
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  });

  it('never carries a GA id in private customer deploys', async () => {
    const dist = join(work, 'dist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<html></html>');
    const proj = join(work, 'projects', 'kunde-z');
    mkdirSync(join(proj, 'models'), { recursive: true });
    writeFileSync(join(proj, 'project.json'),
      JSON.stringify({ name: 'Kunde Z', code: 'cafebabe', settings: {}, documents: [] }));

    // Even a (stale) caller passing a GA id must not leak it into the staging.
    const staging = await stageHostedProject({
      distDir: dist, projectDir: proj, googleAnalyticsId: 'G-TEST123',
    } as never);
    try {
      const settings = JSON.parse(readFileSync(join(staging, 'settings.json'), 'utf8'));
      expect(settings.analytics.googleAnalyticsId).toBe('');
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  });

  it('encrypts GLBs in place and flags settings when a password is given (plan-267)', async () => {
    const dist = join(work, 'dist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<html></html>');
    const proj = join(work, 'projects', 'kunde-enc');
    mkdirSync(join(proj, 'models'), { recursive: true });
    const plainGlb = 'glTF-CUSTOMER-GEOMETRY-BYTES';
    writeFileSync(join(proj, 'models', 'machine.glb'), plainGlb);
    writeFileSync(join(proj, 'project.json'),
      JSON.stringify({ name: 'Kunde Enc', code: 'facefeed', settings: { defaultModel: 'machine.glb' }, documents: [{ id: 'machine', path: 'models/machine.glb' }] }));

    const fragmentSecret = generateFragmentSecret();
    const staging = await stageHostedProject({
      distDir: dist, projectDir: proj,
      encryption: { password: 'geheim-2027', fragmentSecret, iterations: 1000 },
    });
    try {
      // Same .glb name, but the body is now an RVE1 envelope (not the plaintext).
      const staged = readFileSync(join(staging, 'p', 'models', 'machine.glb'));
      expect(isEncryptedEnvelope(staged)).toBe(true);
      expect(staged.toString('utf8')).not.toContain('CUSTOMER');
      // settings.json advertises encryption and carries the key probe (plan-759 F5).
      const settings = JSON.parse(readFileSync(join(staging, 'settings.json'), 'utf8'));
      expect(settings.encryption.enabled).toBe(true);
      expect(typeof settings.encryption.probe).toBe('string');
      // Round-trips with the same password + fragment.
      const back = await decryptGlb(new Uint8Array(staged), 'geheim-2027', fragmentSecret);
      expect(new TextDecoder().decode(back)).toBe(plainGlb);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  });
});

// ─── 9.4b applyPublicModelAllowlist ──────────────────────────────────────

describe('applyPublicModelAllowlist', () => {
  let work: string;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'rvallow-')); });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  /** Build a dist/ mirroring a real public build: verbatim models/ + library/,
   *  plus the hashed assets/ duplicates Vite emits for every globbed GLB. */
  function makeDist(): string {
    const dist = join(work, 'dist');
    mkdirSync(join(dist, 'models', 'library', 'PalletHandling'), { recursive: true });
    mkdirSync(join(dist, 'assets'), { recursive: true });
    // top-level models (verbatim publicDir copies)
    for (const f of ['DemoRealvirtualWeb.glb', 'DemoRobotIK.glb', 'EuropalletEmpty.glb', 'tests.glb']) {
      writeFileSync(join(dist, 'models', f), 'GLB');
    }
    // planner library (must always survive)
    for (const f of ['Europallet.glb', 'EuropalletLoaded.glb', 'ChainConveyor-1m.glb']) {
      writeFileSync(join(dist, 'models', 'library', 'PalletHandling', f), 'GLB');
    }
    writeFileSync(join(dist, 'models', 'library', 'project.json'), '{"id":"prj_realvirtual_library","documents":[]}');
    // hashed assets/ duplicates (Vite content hash; note a hash may contain '-')
    for (const f of [
      'DemoRealvirtualWeb-D17zvQbu.glb', 'DemoRobotIK-DVCOxFk2.glb',
      'EuropalletEmpty-CRO-B5qD.glb', 'tests-Du1D0p2I.glb',
      'Europallet-YuOv3y_q.glb', 'EuropalletLoaded-Dc8dx8gC.glb', 'ChainConveyor-1m-CFqim7Ud.glb',
      'index-abc.js',
    ]) {
      writeFileSync(join(dist, 'assets', f), 'X');
    }
    return dist;
  }

  it('keeps DemoRealvirtual* + library, prunes the rest incl. hashed copies', () => {
    const dist = makeDist();
    const res = applyPublicModelAllowlist(dist, { prefix: 'DemoRealvirtual' });

    expect(res.kept).toEqual(['DemoRealvirtualWeb.glb']);
    expect(res.dropped).toEqual(['DemoRobotIK.glb', 'EuropalletEmpty.glb', 'tests.glb']);

    // top-level models pruned / kept on disk
    expect(existsSync(join(dist, 'models', 'DemoRealvirtualWeb.glb'))).toBe(true);
    expect(existsSync(join(dist, 'models', 'DemoRobotIK.glb'))).toBe(false);
    expect(existsSync(join(dist, 'models', 'EuropalletEmpty.glb'))).toBe(false);
    expect(existsSync(join(dist, 'models', 'tests.glb'))).toBe(false);

    // planner library fully intact
    expect(existsSync(join(dist, 'models', 'library', 'PalletHandling', 'Europallet.glb'))).toBe(true);
    expect(existsSync(join(dist, 'models', 'library', 'PalletHandling', 'EuropalletLoaded.glb'))).toBe(true);
    expect(existsSync(join(dist, 'models', 'library', 'project.json'))).toBe(true);

    // hashed duplicates of dropped models removed; demo + library + non-glb kept
    expect(existsSync(join(dist, 'assets', 'DemoRobotIK-DVCOxFk2.glb'))).toBe(false);
    expect(existsSync(join(dist, 'assets', 'tests-Du1D0p2I.glb'))).toBe(false);
    expect(existsSync(join(dist, 'assets', 'EuropalletEmpty-CRO-B5qD.glb'))).toBe(false); // hash with '-'
    expect(existsSync(join(dist, 'assets', 'DemoRealvirtualWeb-D17zvQbu.glb'))).toBe(true);
    expect(existsSync(join(dist, 'assets', 'index-abc.js'))).toBe(true);

    // EuropalletEmpty must NOT take down library Europallet*/loaded assets (hyphen boundary)
    expect(existsSync(join(dist, 'assets', 'Europallet-YuOv3y_q.glb'))).toBe(true);
    expect(existsSync(join(dist, 'assets', 'EuropalletLoaded-Dc8dx8gC.glb'))).toBe(true);
    expect(existsSync(join(dist, 'assets', 'ChainConveyor-1m-CFqim7Ud.glb'))).toBe(true);
    expect(res.droppedAssets).toEqual(
      ['DemoRobotIK-DVCOxFk2.glb', 'EuropalletEmpty-CRO-B5qD.glb', 'tests-Du1D0p2I.glb'],
    );
  });

  // plan-737: this pass no longer writes models.json. The selector reads the
  // demo manifest directly, so a second derivation of the same set — which after
  // the folder move would also have carried the WRONG urls — was removed rather
  // than repointed. models.json survives only where it is genuinely the deploy
  // own statement about itself (stagePrivateProject / a foreign host).
  it('does not write a models.json — the manifest is the only catalogue', () => {
    const dist = makeDist();
    applyPublicModelAllowlist(dist, { prefix: 'DemoRealvirtual' });
    expect(existsSync(join(dist, 'models.json'))).toBe(false);
  });

  it('dry-run computes the report without deleting or writing', () => {
    const dist = makeDist();
    const res = applyPublicModelAllowlist(dist, { prefix: 'DemoRealvirtual', dryRun: true });
    expect(res.dropped).toEqual(['DemoRobotIK.glb', 'EuropalletEmpty.glb', 'tests.glb']);
    expect(existsSync(join(dist, 'models', 'tests.glb'))).toBe(true);           // not deleted
    expect(existsSync(join(dist, 'assets', 'tests-Du1D0p2I.glb'))).toBe(true);  // not deleted
    expect(existsSync(join(dist, 'models.json'))).toBe(false);                  // not written
  });

  it('is idempotent on an already-pruned dist/', () => {
    const dist = makeDist();
    applyPublicModelAllowlist(dist, { prefix: 'DemoRealvirtual' });
    const res = applyPublicModelAllowlist(dist, { prefix: 'DemoRealvirtual' });
    expect(res.kept).toEqual(['DemoRealvirtualWeb.glb']);
    expect(res.dropped).toEqual([]);
    expect(res.droppedAssets).toEqual([]);
  });

  it('default prefix is DemoRealvirtual only (user decision 2026-08-30: RobotIK + CSGMachining are internal dev/test models)', () => {
    expect(PUBLIC_MODEL_PREFIX).toBe('DemoRealvirtual');
  });

  it('comma-separated prefix list keeps a model matching ANY prefix', () => {
    // Mechanic test with an explicit two-prefix list — the DEFAULT list is a
    // single prefix since the 2026-08-30 decision (CSGMachining internal), so
    // the multi-prefix behaviour is exercised via the override parameter.
    const dist = makeDist();
    writeFileSync(join(dist, 'models', 'DemoCSGMachining.glb'), 'GLB');
    writeFileSync(join(dist, 'assets', 'DemoCSGMachining-DwwnP9kU.glb'), 'X');
    const res = applyPublicModelAllowlist(dist, { prefix: 'DemoRealvirtual,DemoCSGMachining' });
    expect(res.kept).toEqual(['DemoCSGMachining.glb', 'DemoRealvirtualWeb.glb']);
    expect(existsSync(join(dist, 'models', 'DemoCSGMachining.glb'))).toBe(true);
    expect(existsSync(join(dist, 'assets', 'DemoCSGMachining-DwwnP9kU.glb'))).toBe(true);
    expect(existsSync(join(dist, 'models.json'))).toBe(false);
  });
});

// ─── 9.4c applyPublicScenePruning ────────────────────────────────────────

describe('applyPublicScenePruning', () => {
  let work: string;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'rvscene-')); });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  /**
   * A dist as a CURRENT build produces it (plan-731): the documents are
   * `project.json` rows at the deploy root, and the dev-only one is marked
   * `devOnly` rather than named "Test*".
   *
   * The fixture deliberately gives the dev-only document a name that the OLD
   * filename rule would not have caught, and puts it outside `scenes/` — which
   * is where plan-731 2a moved the real one. If the manifest pass were missing,
   * this fixture would ship.
   */
  function makeManifestDist(): string {
    const dist = join(work, 'mdist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, 'DemoRealvirtualWeb.glb'), 'glTF');
    writeFileSync(join(dist, 'DemoPlanner.glb'), 'glTF');
    writeFileSync(join(dist, 'Turntable-Loop-Fixture.glb'), 'glTF');
    writeFileSync(join(dist, 'project.json'), JSON.stringify({
      schemaVersion: 2,
      id: 'prj_sample',
      name: 'DemoRealvirtual',
      settings: { defaultModel: 'DemoRealvirtualWeb.glb' },
      documents: [
        { id: 'doc_a', name: 'Demo', path: 'DemoRealvirtualWeb.glb', section: 'models' },
        { id: 'doc_b', name: 'Planner', path: 'DemoPlanner.glb', section: 'scenes' },
        {
          id: 'doc_fix', name: 'Fixture', path: 'Turntable-Loop-Fixture.glb',
          section: 'scenes', devOnly: true,
        },
      ],
    }, null, 2));
    return dist;
  }

  /** A dist from an OLDER source tree: a curated index.json, no devOnly rows. */
  function makeDist(): string {
    const dist = join(work, 'dist');
    mkdirSync(join(dist, 'scenes'), { recursive: true });
    writeFileSync(join(dist, 'scenes', 'DemoPlanner.glb'), 'glTF');
    writeFileSync(join(dist, 'scenes', 'Test-DES-Turntable-Loop.glb'), 'glTF');
    writeFileSync(join(dist, 'scenes', 'test-lowercase.glb'), 'glTF'); // case-insensitive
    writeFileSync(join(dist, 'scenes', 'index.json'), JSON.stringify([
      { file: 'DemoPlanner.glb', name: 'Planner Demo', mode: 'planner' },
      { file: 'Test-DES-Turntable-Loop.glb', name: 'Test DES Turntable Loop', mode: 'des' },
      { file: 'test-lowercase.glb', name: 'lc', mode: 'des' },
    ], null, 2));
    return dist;
  }

  it('deletes the devOnly document and its row, wherever the file sits', () => {
    // plan-731 2k: the manifest decides. The fixture's NAME would not have
    // matched the old "Test*" rule and it does not live in scenes/ — so this
    // passes only because the row said so.
    const dist = makeManifestDist();
    const res = applyPublicScenePruning(dist, { prefix: 'Test' });

    expect(res.dropped).toEqual(['Turntable-Loop-Fixture.glb']);
    expect(res.kept).toEqual(['DemoPlanner.glb', 'DemoRealvirtualWeb.glb']);

    expect(existsSync(join(dist, 'Turntable-Loop-Fixture.glb'))).toBe(false);
    expect(existsSync(join(dist, 'DemoPlanner.glb'))).toBe(true);
    expect(existsSync(join(dist, 'DemoRealvirtualWeb.glb'))).toBe(true);

    // The SHIPPED manifest no longer names it — a row without a file is the
    // 404 only the visitor ever sees.
    const shipped = JSON.parse(readFileSync(join(dist, 'project.json'), 'utf8'));
    expect(shipped.documents.map((d: { id: string }) => d.id)).toEqual(['doc_a', 'doc_b']);
    // Everything else about the manifest is carried through untouched.
    expect(shipped.settings.defaultModel).toBe('DemoRealvirtualWeb.glb');
    expect(shipped.id).toBe('prj_sample');
  });

  it('is idempotent over the manifest pass', () => {
    const dist = makeManifestDist();
    applyPublicScenePruning(dist, { prefix: 'Test' });
    const again = applyPublicScenePruning(dist, { prefix: 'Test' });
    expect(again.dropped).toEqual([]);
    expect(again.kept).toEqual(['DemoPlanner.glb', 'DemoRealvirtualWeb.glb']);
  });

  it('dry-run over a manifest dist reports without deleting or rewriting', () => {
    const dist = makeManifestDist();
    const res = applyPublicScenePruning(dist, { prefix: 'Test', dryRun: true });
    expect(res.dropped).toEqual(['Turntable-Loop-Fixture.glb']);
    expect(existsSync(join(dist, 'Turntable-Loop-Fixture.glb'))).toBe(true);
    const shipped = JSON.parse(readFileSync(join(dist, 'project.json'), 'utf8'));
    expect(shipped.documents).toHaveLength(3);
  });

  it('the filename fallback still catches a dist from an older source tree', () => {
    // No devOnly anywhere in this dist — the defensive pass is all there is,
    // and a pruner that silently stopped pruning is how a fixture reaches the
    // public CDN.
    const dist = makeDist();
    const res = applyPublicScenePruning(dist, { prefix: 'Test' });

    expect(res.kept).toEqual(['scenes/DemoPlanner.glb']);
    expect(res.dropped)
      .toEqual(['scenes/Test-DES-Turntable-Loop.glb', 'scenes/test-lowercase.glb']);

    expect(existsSync(join(dist, 'scenes', 'DemoPlanner.glb'))).toBe(true);
    expect(existsSync(join(dist, 'scenes', 'Test-DES-Turntable-Loop.glb'))).toBe(false);
    expect(existsSync(join(dist, 'scenes', 'test-lowercase.glb'))).toBe(false);
  });

  it('still prunes a legacy .scene.json example from an older dist', () => {
    // Phase 6 deletes the JSON world; until then a dist built from an older
    // source tree must not smuggle a test scene onto the public CDN.
    const dist = join(work, 'legacy-dist');
    mkdirSync(join(dist, 'scenes'), { recursive: true });
    writeFileSync(join(dist, 'scenes', 'Test-Old.scene.json'), '{}');
    writeFileSync(join(dist, 'scenes', 'DemoPlanner.scene.json'), '{}');
    const res = applyPublicScenePruning(dist, { prefix: 'Test' });
    expect(res.dropped).toEqual(['scenes/Test-Old.scene.json']);
    expect(existsSync(join(dist, 'scenes', 'Test-Old.scene.json'))).toBe(false);
    expect(existsSync(join(dist, 'scenes', 'DemoPlanner.scene.json'))).toBe(true);
  });

  it('rewrites index.json to drop the Test* entries', () => {
    const dist = makeDist();
    applyPublicScenePruning(dist, { prefix: 'Test' });
    const idx = JSON.parse(readFileSync(join(dist, 'scenes', 'index.json'), 'utf8'));
    expect(idx).toEqual([{ file: 'DemoPlanner.glb', name: 'Planner Demo', mode: 'planner' }]);
  });

  it('dry-run reports without deleting or rewriting', () => {
    const dist = makeDist();
    const res = applyPublicScenePruning(dist, { prefix: 'Test', dryRun: true });
    expect(res.dropped)
      .toEqual(['scenes/Test-DES-Turntable-Loop.glb', 'scenes/test-lowercase.glb']);
    expect(existsSync(join(dist, 'scenes', 'Test-DES-Turntable-Loop.glb'))).toBe(true); // not deleted
    const idx = JSON.parse(readFileSync(join(dist, 'scenes', 'index.json'), 'utf8'));
    expect(idx).toHaveLength(3);                                                        // not rewritten
  });

  it('is idempotent and a no-op when there is no scenes/ dir', () => {
    const dist = makeDist();
    applyPublicScenePruning(dist, { prefix: 'Test' });
    const res = applyPublicScenePruning(dist, { prefix: 'Test' });
    expect(res.dropped).toEqual([]);
    expect(res.kept).toEqual(['scenes/DemoPlanner.glb']);

    const empty = join(work, 'empty-dist');
    mkdirSync(empty, { recursive: true });
    expect(applyPublicScenePruning(empty).dropped).toEqual([]);
  });

  it('default prefix is Test', () => {
    expect(PUBLIC_TEST_SCENE_PREFIX).toBe('Test');
  });
});

// ─── 9.5 BunnyClient.putFile ─────────────────────────────────────────────

describe('BunnyClient.putFile', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('sends AccessKey + glb mime, retries once on 503', async () => {
    const calls: Array<{ url: string; init: { headers: Record<string, string> } }> = [];
    const fetchMock = vi.fn(async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, init });
      const fail = calls.length === 1;
      return {
        status: fail ? 503 : 201,
        ok: !fail,
        text: async () => '',
        json: async () => ({}),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new BunnyClient({ region: 'storage.bunnycdn.com', zone: 'z', storageKey: 'K' });
    await client.putFile(Buffer.from('x'), 'demo/m.glb');

    expect(calls.length).toBe(2); // retry happened
    expect(calls[1].init.headers['AccessKey']).toBe('K');
    expect(calls[1].init.headers['Content-Type']).toBe('model/gltf-binary');
  });

  it('mimeType declares UTF-8 for licence text/Markdown and maps binary assets', () => {
    expect(mimeType('a/b.txt')).toBe('text/plain; charset=utf-8');
    expect(mimeType('a/b.md')).toBe('text/markdown; charset=utf-8');
    expect(mimeType('a/b.glb')).toBe('model/gltf-binary');
    expect(mimeType('a/b.html')).toBe('text/html');
    expect(mimeType('a/b.unknownext')).toBe('application/octet-stream');
  });

  it('skips fetch entirely in dry-run mode', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const client = new BunnyClient({ region: 'storage.bunnycdn.com', zone: 'z', storageKey: 'K', dryRun: true });
    await client.putFile(Buffer.from('x'), 'demo/m.glb');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── 9.6 config + region ─────────────────────────────────────────────────

describe('config', () => {
  it('throws when BUNNY_STORAGE_KEY missing', () => {
    expect(() => loadConfig({ BUNNY_STORAGE_ZONE: 'z' })).toThrow(/BUNNY_STORAGE_KEY/);
  });
  it('throws when BUNNY_STORAGE_ZONE missing', () => {
    expect(() => loadConfig({ BUNNY_STORAGE_KEY: 'k' })).toThrow(/BUNNY_STORAGE_ZONE/);
  });
  it('normalizes region label suffix', () => {
    expect(normalizeRegion('storage.bunnycdn.com (Falkenstein DE)')).toBe('storage.bunnycdn.com');
    expect(normalizeRegion(undefined)).toBe('storage.bunnycdn.com'); // default
  });
  it('returns GA id from env', () => {
    const cfg = loadConfig({ BUNNY_STORAGE_KEY: 'k', BUNNY_STORAGE_ZONE: 'z', GA_MEASUREMENT_ID: 'G-X' });
    expect(cfg.googleAnalyticsId).toBe('G-X');
  });
});

// ─── 9.7 buildEnvForMode ─────────────────────────────────────────────────

describe('buildEnvForMode', () => {
  it('public build sets VITE_PUBLIC_BUILD=1', () => {
    expect(buildEnvForMode('public', {}).VITE_PUBLIC_BUILD).toBe('1');
  });
  it('private build must NOT set VITE_PUBLIC_BUILD', () => {
    expect(buildEnvForMode('private', {}).VITE_PUBLIC_BUILD).toBeUndefined();
  });
  it('passes base path as VITE_BASE', () => {
    expect(buildEnvForMode('public', { base: '/demo/' }).VITE_BASE).toBe('/demo/');
  });
});

// ─── R11: listRecursive + buildRemoteIndex (IsDirectory filter) ──────────

describe('listRecursive + buildRemoteIndex', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('descends into directories and indexes files (lowercased, dirs filtered)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const u = String(url);
      // root /demo/
      if (/\/z\/demo\/$/.test(u)) {
        return {
          ok: true,
          json: async () => [
            { ObjectName: 'Index.HTML', Length: 10, IsDirectory: false },
            { ObjectName: 'assets', Length: 0, IsDirectory: true },
          ],
        };
      }
      // /demo/assets/
      if (/\/z\/demo\/assets\/$/.test(u)) {
        return {
          ok: true,
          json: async () => [
            { ObjectName: 'app.js', Length: 200, IsDirectory: false },
          ],
        };
      }
      return { ok: false, json: async () => [] };
    }));

    const client = new BunnyClient({ region: 'storage.bunnycdn.com', zone: 'z', storageKey: 'K' });
    const entries = await client.listRecursive('demo');
    const index = buildRemoteIndex(entries);

    expect(index.get('index.html')).toBe(10);     // lowercased
    expect(index.get('assets/app.js')).toBe(200);  // nested
    expect(index.has('assets')).toBe(false);       // directory not indexed
  });

  it('returns empty list when remote path does not exist yet', async () => {
    // plan-487: only a 404 means "nothing remote yet"; every other failure now throws (9.5).
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404, text: async () => '', json: async () => [] })));
    const client = new BunnyClient({ region: 'storage.bunnycdn.com', zone: 'z', storageKey: 'K' });
    const entries = await client.listRecursive('newdemo');
    expect(entries).toEqual([]);
  });
});

// ─── R11: purge condition ────────────────────────────────────────────────

describe('BunnyClient.purge', () => {
  beforeEach(() => vi.restoreAllMocks());
  afterEach(() => vi.restoreAllMocks());

  it('skips purge (no fetch) when account key / pull zone missing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const client = new BunnyClient({ region: 'storage.bunnycdn.com', zone: 'z', storageKey: 'K' });
    const ok = await client.purge();
    expect(ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('purges once when account key + pull zone set', async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init: { method: string; headers: Record<string, string> }) =>
        ({ ok: true, text: async () => '' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const client = new BunnyClient({
      region: 'storage.bunnycdn.com', zone: 'z', storageKey: 'K',
      accountKey: 'ACC', pullZoneId: '12345',
    });
    const ok = await client.purge();
    expect(ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0];
    expect(String(call[0])).toBe('https://api.bunny.net/pullzone/12345/purgeCache');
    expect(call[1].method).toBe('POST');
    expect(call[1].headers.AccessKey).toBe('ACC');
  });

  it('does not fetch when dry-run', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const client = new BunnyClient({
      region: 'storage.bunnycdn.com', zone: 'z', storageKey: 'K',
      accountKey: 'ACC', pullZoneId: '12345', dryRun: true,
    });
    const ok = await client.purge();
    expect(ok).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ─── SEO artifacts (public deploy) ───────────────────────────────────────

describe('SEO artifacts', () => {
  const PAGE_URL = 'https://web.realvirtual.io/demo/';
  let dist: string;

  function makeDist(withOgImage = false): string {
    const dir = mkdtempSync(join(tmpdir(), 'rv-seo-test-'));
    writeFileSync(
      join(dir, 'index.html'),
      '<!DOCTYPE html>\n<html><head>\n  <title>realvirtual WEB</title>\n</head>\n<body></body></html>\n',
    );
    writeFileSync(join(dir, 'pwa-512x512.png'), 'png');
    if (withOgImage) writeFileSync(join(dir, 'og-image.png'), 'png');
    return dir;
  }

  afterEach(() => {
    if (dist && existsSync(dist)) rmSync(dist, { recursive: true, force: true });
  });

  it('default canonical path is demo', () => {
    expect(SEO_CANONICAL_PATH).toBe('demo');
  });

  it('injects canonical + og:url + fallback og:image with summary card', () => {
    dist = makeDist(false);
    expect(injectSeoTags(dist, { pageUrl: PAGE_URL })).toBe(true);
    const html = readFileSync(join(dist, 'index.html'), 'utf8');
    expect(html).toContain(`<link rel="canonical" href="${PAGE_URL}" />`);
    expect(html).toContain(`<meta property="og:url" content="${PAGE_URL}" />`);
    expect(html).toContain(`<meta property="og:image" content="${PAGE_URL}pwa-512x512.png" />`);
    expect(html).toContain('<meta name="twitter:card" content="summary" />');
    expect(html).toContain('</head>'); // head still closed exactly once
    expect(html.match(/<\/head>/g)?.length).toBe(1);
  });

  it('prefers og-image.png with summary_large_image card when present', () => {
    dist = makeDist(true);
    injectSeoTags(dist, { pageUrl: PAGE_URL });
    const html = readFileSync(join(dist, 'index.html'), 'utf8');
    expect(html).toContain(`<meta property="og:image" content="${PAGE_URL}og-image.png" />`);
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image" />');
  });

  it('is idempotent — second injection is a no-op', () => {
    dist = makeDist(false);
    injectSeoTags(dist, { pageUrl: PAGE_URL });
    const once = readFileSync(join(dist, 'index.html'), 'utf8');
    expect(injectSeoTags(dist, { pageUrl: PAGE_URL })).toBe(false);
    expect(readFileSync(join(dist, 'index.html'), 'utf8')).toBe(once);
  });

  it('dry-run reports true but writes nothing', () => {
    dist = makeDist(false);
    const before = readFileSync(join(dist, 'index.html'), 'utf8');
    expect(injectSeoTags(dist, { pageUrl: PAGE_URL, dryRun: true })).toBe(true);
    expect(readFileSync(join(dist, 'index.html'), 'utf8')).toBe(before);
  });

  it('injectNoindex adds the robots meta exactly once', () => {
    dist = makeDist(false);
    const indexPath = join(dist, 'index.html');
    expect(injectNoindex(indexPath)).toBe(true);
    const html = readFileSync(indexPath, 'utf8');
    expect(html).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(injectNoindex(indexPath)).toBe(false); // idempotent
  });

  it('writeSeoArtifacts writes sitemap.xml + robots.txt with absolute URLs', () => {
    dist = makeDist(false);
    const { robots, sitemap } = writeSeoArtifacts(dist, { pageUrl: PAGE_URL });
    expect(readFileSync(join(dist, 'sitemap.xml'), 'utf8')).toBe(sitemap);
    expect(readFileSync(join(dist, 'robots.txt'), 'utf8')).toBe(robots);
    expect(sitemap).toContain(`<loc>${PAGE_URL}</loc>`);
    expect(robots).toContain(`Sitemap: ${PAGE_URL}sitemap.xml`);
    expect(robots).toContain('User-agent: *');
  });

  it('writeSeoArtifacts dry-run writes no files', () => {
    dist = makeDist(false);
    writeSeoArtifacts(dist, { pageUrl: PAGE_URL, dryRun: true });
    expect(existsSync(join(dist, 'sitemap.xml'))).toBe(false);
    expect(existsSync(join(dist, 'robots.txt'))).toBe(false);
  });
});

// ─── 9.5 plan-726: the manifest curates the public deploy ────────────────

/**
 * Before plan-726 the only curator of the public demo was a filename prefix
 * (`DemoRealvirtual,DemoCSGMachining`), and the demo's own `project.json` had
 * no say. That had a live consequence: `DemoRobotIK.glb` is a demo model, it is
 * listed in the manifest, and it matches NEITHER prefix — so every public and
 * `--demo` deploy silently deleted it before upload.
 *
 * These nets pin the three parts of the fix: the manifest is read, it wins over
 * the prefix, and a manifest that names something the build does not contain
 * stops the deploy instead of shipping a 404 the visitor finds first.
 */
describe('publicDemoModelAllowlist (plan-726)', () => {
  let work: string;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'rv726-allow-')); });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  const manifest = (documents: unknown[]) => JSON.stringify({
    schemaVersion: 2, id: 'prj_sample', name: 'DemoRealvirtual', documents,
  });

  it('is null for a dist/ with no manifest — the prefix rule still applies', () => {
    // Null and [] are different answers and the caller branches on it: null is
    // "no manifest, use the prefix", [] is "the manifest declares no models".
    expect(publicDemoModelAllowlist(work)).toBeNull();
  });

  it('reads only models/ documents, ignoring scenes and library', () => {
    writeFileSync(join(work, 'project.json'), manifest([
      { id: 'a', path: 'models/DemoRealvirtualWeb.glb', section: 'models' },
      { id: 'b', path: 'models/DemoRobotIK.glb', section: 'models' },
      { id: 'c', path: 'scenes/DemoPlanner.glb', section: 'scenes' },
      { id: 'd', path: 'library/PalletHandling/Europallet.glb', section: 'library' },
    ]));
    const models = publicDemoModelAllowlist(work);
    // Not null: the manifest was just written. The distinction matters — null
    // would mean "no manifest, fall back to the prefix rule".
    expect(models).not.toBeNull();
    expect(models!.sort()).toEqual(['DemoRealvirtualWeb.glb', 'DemoRobotIK.glb']);
  });

  it('KEEPS DemoRobotIK.glb, which every prefix deploy deletes today', () => {
    const dist = join(work, 'dist');
    mkdirSync(join(dist, 'models'), { recursive: true });
    for (const f of ['DemoRealvirtualWeb.glb', 'DemoRobotIK.glb', 'tests.glb']) {
      writeFileSync(join(dist, 'models', f), 'GLB');
    }
    writeFileSync(join(dist, 'project.json'), manifest([
      { id: 'a', path: 'models/DemoRealvirtualWeb.glb', section: 'models' },
      { id: 'b', path: 'models/DemoRobotIK.glb', section: 'models' },
    ]));

    // The bug, restated: the built-in prefixes drop it.
    expect(applyPublicModelAllowlist(dist, { prefix: PUBLIC_MODEL_PREFIX, dryRun: true }).dropped)
      .toContain('DemoRobotIK.glb');

    // The manifest keeps it, and still prunes the scratch fixture.
    const res = applyPublicModelAllowlist(dist, { keep: publicDemoModelAllowlist(dist) });
    expect(res.kept).toEqual(['DemoRealvirtualWeb.glb', 'DemoRobotIK.glb']);
    expect(res.dropped).toEqual(['tests.glb']);
    expect(existsSync(join(dist, 'models', 'DemoRobotIK.glb'))).toBe(true);
    expect(existsSync(join(dist, 'models', 'tests.glb'))).toBe(false);
  });

  it('an explicit keep list REPLACES the prefix rather than adding to it', () => {
    const dist = join(work, 'dist');
    mkdirSync(join(dist, 'models'), { recursive: true });
    for (const f of ['DemoRealvirtualWeb.glb', 'DemoCSGMachining.glb']) {
      writeFileSync(join(dist, 'models', f), 'GLB');
    }
    // `DemoCSGMachining` matches a built-in prefix but is NOT in the keep list.
    const res = applyPublicModelAllowlist(dist, { keep: ['DemoRealvirtualWeb.glb'] });
    expect(res.kept).toEqual(['DemoRealvirtualWeb.glb']);
    expect(res.dropped).toEqual(['DemoCSGMachining.glb']);
  });

  it('the pre-726 signature still works — no keep, prefix as before', () => {
    // The existing net calls `applyPublicModelAllowlist(dist)` with no options
    // at all; the new parameter had to be additive.
    const dist = join(work, 'dist');
    mkdirSync(join(dist, 'models'), { recursive: true });
    writeFileSync(join(dist, 'models', 'DemoRealvirtualWeb.glb'), 'GLB');
    writeFileSync(join(dist, 'models', 'tests.glb'), 'GLB');
    expect(applyPublicModelAllowlist(dist).kept).toEqual(['DemoRealvirtualWeb.glb']);
  });
});

describe('publicDemoManifestMisses — the contradiction guard (plan-726 F5)', () => {
  let work: string;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'rv726-guard-')); });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  function distWith(documents: unknown[], files: string[]): string {
    const dist = join(work, 'dist');
    mkdirSync(join(dist, 'models'), { recursive: true });
    mkdirSync(join(dist, 'scenes'), { recursive: true });
    for (const rel of files) {
      mkdirSync(join(dist, rel.split('/').slice(0, -1).join('/')), { recursive: true });
      writeFileSync(join(dist, rel), 'GLB');
    }
    writeFileSync(join(dist, 'project.json'), JSON.stringify({
      schemaVersion: 2, id: 'prj_sample', name: 'DemoRealvirtual', documents,
    }));
    return dist;
  }

  const FOUR = [
    { id: 'a', path: 'models/DemoRealvirtualWeb.glb', section: 'models' },
    { id: 'b', path: 'models/DemoRobotIK.glb', section: 'models' },
    { id: 'c', path: 'models/DemoCSGMachining.glb', section: 'models' },
    { id: 'd', path: 'scenes/DemoPlanner.glb', section: 'scenes' },
  ];
  const FOUR_FILES = [
    'models/DemoRealvirtualWeb.glb', 'models/DemoRobotIK.glb',
    'models/DemoCSGMachining.glb', 'scenes/DemoPlanner.glb',
  ];

  it('passes when every declared document is in the build', () => {
    expect(publicDemoManifestMisses(distWith(FOUR, FOUR_FILES))).toEqual([]);
  });

  it('accepts relocated identities without requiring their former bytes in the demo', () => {
    const dist = distWith(FOUR, FOUR_FILES);
    const path = join(dist, 'project.json');
    const manifest = JSON.parse(readFileSync(path, 'utf8'));
    manifest.relocated = [{ documentId: 'doc_moved', projectId: 'prj_other' }];
    writeFileSync(path, JSON.stringify(manifest));
    expect(publicDemoManifestMisses(dist)).toEqual([]);
  });

  it('reports a model the pruning removed', () => {
    const dist = distWith(FOUR, FOUR_FILES.filter(f => !f.endsWith('DemoRobotIK.glb')));
    expect(publicDemoManifestMisses(dist)).toEqual(['models/DemoRobotIK.glb']);
  });

  it('reports a SCENE too — the pass that prunes those is a different one', () => {
    // The guard had to span both sections: `scenes/` is pruned by the
    // prefix-based `applyPublicScenePruning`, so a guard hanging off the model
    // allowlist would never have looked at the fourth document of the demo.
    const dist = distWith(FOUR, FOUR_FILES.filter(f => !f.startsWith('scenes/')));
    expect(publicDemoManifestMisses(dist)).toEqual(['scenes/DemoPlanner.glb']);
  });

  it('catches a case-only mismatch, which the storage zone would 404 on', () => {
    // `existsSync('Models/x.glb')` answers true on Windows and macOS and the
    // Linux CDN then serves nothing. This is the typo that survives every
    // local check.
    const dist = distWith(
      [{ id: 'a', path: 'Models/DemoRealvirtualWeb.glb', section: 'models' }],
      ['models/DemoRealvirtualWeb.glb'],
    );
    expect(publicDemoManifestMisses(dist)).toEqual(['Models/DemoRealvirtualWeb.glb']);
  });

  it('ignores library documents, which are staged by another step', () => {
    const dist = distWith(
      [{ id: 'l', path: 'library/PalletHandling/Europallet.glb', section: 'library' }],
      [],
    );
    expect(publicDemoManifestMisses(dist)).toEqual([]);
  });

  it('is vacuously satisfied for a dist/ with no manifest', () => {
    // A private customer deploy publishes no root manifest at all, and the
    // guard must not invent an opinion about it.
    expect(publicDemoManifestMisses(work)).toEqual([]);
  });
});

describe('project.json cache posture (plan-726 Phase 3)', () => {
  it('is an always-upload file, so an edit of equal size still ships', () => {
    // It lives at a FIXED url and the runtime boots from it, so it must never
    // be diffed by size like a hashed build asset — a renamed document or a
    // swapped start document routinely leaves the byte count untouched.
    expect(ALWAYS_UPLOAD_FILES.has('project.json')).toBe(true);
  });
});

// ─── plan-731 Phase 4 (F6): the release gate on the public dist ───────────

/**
 * The `dist/` this channel is about to upload must fully resolve.
 *
 * `demo-manifest-invariants` makes the same assertion about the SOURCE TREE,
 * and the source tree is not what anybody downloads: between it and the CDN sit
 * the model allowlist and the scene prune, either of which can leave the
 * manifest naming something that is no longer there. This is that assertion
 * moved onto the artefact.
 *
 * Both public shapes are covered — the ordinary public demo and `--demo` — via
 * the same helper, so neither can end up checking less than the other.
 */
describe('the public dist passes the release gate (plan-731 F6)', () => {
  let gwork: string;
  beforeEach(() => { gwork = mkdtempSync(join(tmpdir(), 'rvgate-')); });
  afterEach(() => { rmSync(gwork, { recursive: true, force: true }); });

  /** A dist as a build produces it: documents at the root, fixture marked. */
  function makeDeployDist(name: string): string {
    const dist = join(gwork, name);
    mkdirSync(dist, { recursive: true });
    for (const f of [
      'DemoRealvirtualWeb.glb', 'DemoRealvirtualWeb.settings.json',
      'DemoPlanner.glb', 'Turntable-Fixture.glb',
    ]) writeFileSync(join(dist, f), 'glTF');
    writeFileSync(join(dist, 'project.json'), JSON.stringify({
      schemaVersion: 2,
      id: 'prj_sample',
      name: 'DemoRealvirtual',
      canonicalName: 'demorealvirtual',
      settings: { defaultModel: 'DemoRealvirtualWeb.glb' },
      documents: [
        {
          id: 'doc_a', name: 'Demo', path: 'DemoRealvirtualWeb.glb', section: 'models',
          settingsPath: 'DemoRealvirtualWeb.settings.json',
        },
        { id: 'doc_b', name: 'Planner', path: 'DemoPlanner.glb', section: 'scenes' },
        {
          id: 'doc_f', name: 'Fixture', path: 'Turntable-Fixture.glb',
          section: 'scenes', devOnly: true,
        },
      ],
    }, null, 2));
    return dist;
  }

  it('an unpruned dist FAILS the gate — the fixture is still declared', () => {
    // The negative half (4f), and the proof the positive half below means
    // something: run the gate before the prune and it must refuse.
    const dist = makeDeployDist('unpruned');
    expect(() => assertManifestResolves(dist)).toThrow(/dev-only/);
  });

  it('the pruned dist passes, with the fixture gone from files AND manifest', () => {
    const dist = makeDeployDist('public');
    applyPublicScenePruning(dist, { prefix: PUBLIC_TEST_SCENE_PREFIX });

    const gate = assertManifestResolves(dist);
    expect(gate.documents.map((d) => d.path))
      .toEqual(['DemoRealvirtualWeb.glb', 'DemoPlanner.glb']);
    expect(gate.start.path).toBe('DemoRealvirtualWeb.glb');
    // The sidecar travelled — F5's half of the same gate.
    expect(gate.sidecars).toEqual(['DemoRealvirtualWeb.settings.json']);
    expect(existsSync(join(dist, 'Turntable-Fixture.glb'))).toBe(false);
  });

  it('the --demo dist is held to the same rule, by the same helper', () => {
    // `--demo` differs from the public deploy only in its remote prefix; a
    // second, slightly weaker gate for it is exactly how one channel ends up
    // shipping what the other refuses.
    const dist = makeDeployDist('demo');
    applyPublicScenePruning(dist, { prefix: PUBLIC_TEST_SCENE_PREFIX });
    expect(() => assertManifestResolves(dist)).not.toThrow();
  });

  it('a dist whose manifest names a pruned MODEL fails the gate', () => {
    // The other prune. The allowlist deletes model files without touching the
    // manifest, so this is the case the source-tree assertion structurally
    // cannot see.
    const dist = makeDeployDist('pruned-model');
    applyPublicScenePruning(dist, { prefix: PUBLIC_TEST_SCENE_PREFIX });
    rmSync(join(dist, 'DemoRealvirtualWeb.glb'), { force: true });
    expect(() => assertManifestResolves(dist)).toThrow(/DemoRealvirtualWeb\.glb/);
  });

  it('a dist whose sidecar did not travel fails the gate', () => {
    const dist = makeDeployDist('no-sidecar');
    applyPublicScenePruning(dist, { prefix: PUBLIC_TEST_SCENE_PREFIX });
    rmSync(join(dist, 'DemoRealvirtualWeb.settings.json'), { force: true });
    expect(() => assertManifestResolves(dist)).toThrow(/did not travel/);
  });
});

// ─── plan-737 9.5: the guards work from dist/demo-realvirtual/ ────────────

/**
 * The demo is a FOLDER in the deploy now, and all three public-demo guards had
 * to move with it. The failure they share if one is missed is silence: a guard
 * pointed at `dist/` finds no manifest, returns "nothing to check", and reports
 * success on a build it never looked at.
 *
 * The devOnly row is the load-bearing fixture here — it is the one thing that
 * MUST be deleted before upload, and both halves (file gone, row gone) have to
 * be resolved against the demo folder for it to happen at all.
 */
describe('the demo manifest bypasses the size diff wherever it lives (plan-737)', () => {
  // The rollback runbook (doc-deploy.md §"replace one file") only works if a
  // manifest edit is always re-uploaded. A curator's edit — renaming a
  // document, swapping the start document — routinely leaves the BYTE COUNT
  // untouched, so the size diff would skip exactly the upload that matters.
  //
  // The move into `demo-realvirtual/` is what makes this worth pinning: the
  // predicate matches on the BASENAME, so it survived the move for free — but
  // nothing said so, and `uploadDirectory` carried a second, hand-written
  // spelling of the rule that listed `settings|models|manifest` and omitted
  // `project.json` entirely.
  it('selects demo-realvirtual/project.json even when its size is unchanged', () => {
    expect(ALWAYS_UPLOAD_FILES.has('project.json')).toBe(true);
    expect(isAlwaysUploadFile('demo-realvirtual/project.json')).toBe(true);
    // …and the size-diff selection agrees, which is the behaviour that matters.
    const local = [
      { rel: 'demo-realvirtual/project.json', size: 512, abs: '/x/demo-realvirtual/project.json' },
      { rel: 'demo-realvirtual/DemoRealvirtualWeb.glb', size: 999, abs: '/x/demo-realvirtual/DemoRealvirtualWeb.glb' },
    ];
    // Keys are lowercased — that is the contract `buildRemoteIndex()` produces.
    const remote = new Map([
      ['demo-realvirtual/project.json', 512],
      ['demo-realvirtual/demorealvirtualweb.glb', 999],
    ]);
    const selected = selectFilesToUpload(local, remote, {});
    expect(selected.map(f => f.rel)).toEqual(['demo-realvirtual/project.json']);
  });
});

describe('public demo guards on the demo folder (plan-737)', () => {
  let work: string;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'rvdemo737-')); });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  /** A dist/ in the plan-737 shape: everything the demo owns inside its folder. */
  function makeFolderDist(): string {
    const dist = join(work, 'dist');
    const demo = join(dist, 'demo-realvirtual');
    mkdirSync(demo, { recursive: true });
    mkdirSync(join(dist, 'library', 'PalletHandling'), { recursive: true });
    for (const f of ['DemoRealvirtualWeb.glb', 'DemoPlanner.glb', 'Test-DES-Turntable-Loop.glb', 'Stray.glb']) {
      writeFileSync(join(demo, f), 'GLB');
    }
    writeFileSync(join(demo, 'DemoRealvirtualWeb.settings.json'), '{}');
    writeFileSync(join(dist, 'library', 'PalletHandling', 'Europallet.glb'), 'GLB');
    writeFileSync(join(demo, 'project.json'), JSON.stringify({
      schemaVersion: 2,
      id: 'prj_sample',
      name: 'DemoRealvirtual',
      kind: 'demo',
      settings: { defaultModel: 'DemoRealvirtualWeb.glb' },
      libraries: [{ projectId: 'prj_realvirtual_library', label: 'realvirtual Library', hint: 'library/project.json' }],
      documents: [
        { id: 'doc_a', name: 'Demo', path: 'DemoRealvirtualWeb.glb', settingsPath: 'DemoRealvirtualWeb.settings.json' },
        { id: 'doc_b', name: 'Planner', path: 'DemoPlanner.glb' },
        { id: 'doc_c', name: 'Turntable', path: 'Test-DES-Turntable-Loop.glb', devOnly: true },
      ],
    }, null, 2));
    return dist;
  }

  it('reads the allowlist from the demo folder manifest, root-level rows included', () => {
    // Both halves matter. Before plan-737 this function only accepted
    // `models/<file>` paths, so against a root-level demo manifest it returned
    // `[]` — and `[]` is not "no manifest", it is "keep nothing".
    expect(publicDemoModelAllowlist(makeFolderDist())?.sort()).toEqual([
      'DemoPlanner.glb', 'DemoRealvirtualWeb.glb', 'Test-DES-Turntable-Loop.glb',
    ]);
  });

  it('prunes inside the demo folder and leaves the app-level library alone', () => {
    const dist = makeFolderDist();
    const res = applyPublicModelAllowlist(dist, { keep: publicDemoModelAllowlist(dist)! });
    expect(res.dropped).toEqual(['Stray.glb']);
    expect(existsSync(join(dist, 'demo-realvirtual', 'Stray.glb'))).toBe(false);
    expect(existsSync(join(dist, 'demo-realvirtual', 'DemoRealvirtualWeb.glb'))).toBe(true);
    // The library is a SIBLING of the demo folder and app-level — never curated
    // by this pass, and never pruned by it.
    expect(existsSync(join(dist, 'library', 'PalletHandling', 'Europallet.glb'))).toBe(true);
  });

  it('prunes the devOnly row AND its file from inside the demo folder', () => {
    const dist = makeFolderDist();
    const res = applyPublicScenePruning(dist, { prefix: PUBLIC_TEST_SCENE_PREFIX });
    expect(res.dropped).toContain('Test-DES-Turntable-Loop.glb');
    expect(existsSync(join(dist, 'demo-realvirtual', 'Test-DES-Turntable-Loop.glb'))).toBe(false);
    const shipped = JSON.parse(readFileSync(join(dist, 'demo-realvirtual', 'project.json'), 'utf8'));
    expect(shipped.documents.map((d: { path: string }) => d.path))
      .toEqual(['DemoRealvirtualWeb.glb', 'DemoPlanner.glb']);
  });

  it('prunes the devOnly row\'s saved thumbnail and keeps the shipped ones (plan-776)', () => {
    const dist = makeFolderDist();
    const demo = join(dist, 'demo-realvirtual');
    const manifest = JSON.parse(readFileSync(join(demo, 'project.json'), 'utf8'));
    mkdirSync(join(demo, '.thumbnails'), { recursive: true });
    for (const d of manifest.documents) {
      d.thumbnail = `.thumbnails/${d.id}.0123abcd.webp`;
      writeFileSync(join(demo, d.thumbnail), 'WEBP');
    }
    writeFileSync(join(demo, 'project.json'), JSON.stringify(manifest, null, 2));
    applyPublicScenePruning(dist, { prefix: PUBLIC_TEST_SCENE_PREFIX });
    expect(existsSync(join(demo, '.thumbnails', 'doc_c.0123abcd.webp'))).toBe(false);
    expect(existsSync(join(demo, '.thumbnails', 'doc_a.0123abcd.webp'))).toBe(true);
    expect(existsSync(join(demo, '.thumbnails', 'doc_b.0123abcd.webp'))).toBe(true);
  });

  it('resolves manifest misses against the demo folder, and exempts the library', () => {
    const dist = makeFolderDist();
    applyPublicScenePruning(dist, { prefix: PUBLIC_TEST_SCENE_PREFIX });
    // A healthy build has no misses…
    expect(publicDemoManifestMisses(dist)).toEqual([]);
    // …and a document whose file did not travel is named.
    rmSync(join(dist, 'demo-realvirtual', 'DemoPlanner.glb'), { force: true });
    expect(publicDemoManifestMisses(dist)).toEqual(['DemoPlanner.glb']);
  });

  it('RV_PUBLIC_MODEL_PREFIX still works as the rollback lever on the new basis', () => {
    // doc-deploy.md's incident runbook: an operator overrides the manifest for
    // one deploy. The prefix has to keep matching the files where they now are.
    const dist = makeFolderDist();
    const res = applyPublicModelAllowlist(dist, { prefix: 'DemoRealvirtual' });
    expect(res.kept.sort()).toEqual(['DemoRealvirtualWeb.glb']);
    expect(res.dropped).toContain('Stray.glb');
  });
});

// ─── plan-487: upload ordering, pool, retry, listing, staging ────────────

/** A deploy dist that carries HTML — `makeDeployDist()` above has none, so it cannot
 *  witness the HTML-after-assets ordering. Returns the dist path. */
function makeDeployDistWithHtml(root: string, extraHtml: string[] = []): string {
  const dist = join(root, 'dist');
  const files: Record<string, string> = {
    'index.html': '<html></html>',
    'nested/index.html': '<html>nested</html>',
    'assets/index-a.js': 'a'.repeat(10),
    'assets/chunk-b.js': 'b'.repeat(20),
    'assets/style-c.css': 'c'.repeat(30),
    'models/DemoRealvirtualWeb.glb': 'GLB',
    'settings.json': '{}',
  };
  for (const rel of extraHtml) files[rel] = '<html>extra</html>';
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dist, rel, '..'), { recursive: true });
    writeFileSync(join(dist, rel), text);
  }
  return dist;
}

function countNonHtmlFiles(dist: string): number {
  let count = 0;
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else if (!entry.name.toLowerCase().endsWith('.html')) count++;
    }
  };
  walk(dist);
  return count;
}

describe('uploadDirectory — HTML ordering (plan-487 9.1)', () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv487-order-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  });

  it('starts html only after every asset upload has settled', async () => {
    const settled = new Set<string>();
    const pending = new Map<string, () => void>();
    let htmlStartWitness: { settled: number; expected: number } | null = null;
    let assetCount = 0;

    const client = {
      putFile: async (_bytes: Buffer, remotePath: string) => {
        if (remotePath.endsWith('.html')) {
          // The proof itself: taken at the moment HTML STARTS, not when it ends.
          htmlStartWitness ??= { settled: settled.size, expected: assetCount };
          return;
        }
        await new Promise<void>((release) => pending.set(remotePath, release));
        settled.add(remotePath);
      },
      deleteFile: async () => {},
      listRecursive: async () => [],
    };

    const dist = makeDeployDistWithHtml(work);
    assetCount = countNonHtmlFiles(dist);
    const run = uploadDirectory(client, dist, 'dev', { force: true, dryRun: false, alwaysUploadGlbs: false });

    // Released continuously: works sequentially (one gate at a time) AND in parallel
    // (several gates open at once).
    while (settled.size < assetCount) {
      await vi.waitFor(() => expect(pending.size).toBeGreaterThan(0));
      for (const [path, release] of [...pending]) { pending.delete(path); release(); }
      await new Promise((resolve) => setImmediate(resolve));
    }
    await run;

    expect(htmlStartWitness).not.toBeNull();
    expect(htmlStartWitness!.settled).toBe(htmlStartWitness!.expected);
  });

  it('regression: index.html is uploaded at the last positions', async () => {
    const order: string[] = [];
    const client = {
      putFile: async (_bytes: Buffer, remotePath: string) => { order.push(remotePath); },
      deleteFile: async () => {},
      listRecursive: async () => [],
    };
    const dist = makeDeployDistWithHtml(work);
    await uploadDirectory(client, dist, 'dev', { force: true, dryRun: false, alwaysUploadGlbs: false });
    const htmlCount = 2;
    expect(order.slice(-htmlCount).every((p) => /index\.html$/.test(p))).toBe(true);
    expect(order.slice(0, -htmlCount).some((p) => /\.html$/.test(p))).toBe(false);
  });
});

describe('uploadDirectory — pool semantics (plan-487 9.1b, 9.2)', () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv487-pool-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  });

  it('uploads every *.html — not only index.html — after all assets have settled', async () => {
    const settled = new Set<string>();
    const htmlStarts: number[] = [];
    const client = {
      putFile: async (_bytes: Buffer, remotePath: string) => {
        if (remotePath.endsWith('.html')) { htmlStarts.push(settled.size); return; }
        await new Promise((resolve) => setTimeout(resolve, 5));
        settled.add(remotePath);
      },
      deleteFile: async () => {},
      listRecursive: async () => [],
    };
    const dist = makeDeployDistWithHtml(work, ['help/about.html']);
    const assetCount = countNonHtmlFiles(dist);
    await uploadDirectory(client, dist, 'dev', { force: true, dryRun: false, alwaysUploadGlbs: false });
    expect(htmlStarts).toHaveLength(3);
    expect(htmlStarts.every((count) => count === assetCount)).toBe(true);
  });

  it('a final asset failure uploads no HTML, deletes nothing, and awaits the running uploads', async () => {
    const puts: string[] = [];
    const deletes: string[] = [];
    let slowFinished = false;
    const client = {
      putFile: async (_bytes: Buffer, remotePath: string) => {
        puts.push(remotePath);
        if (remotePath.endsWith('assets/index-a.js')) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          slowFinished = true;
          return;
        }
        if (remotePath.endsWith('assets/chunk-b.js')) throw new Error('HTTP 500 after retries');
      },
      deleteFile: async (path: string) => { deletes.push(path); },
      listRecursive: async () => [{ rel: 'assets/stale-old.js', size: 1, isDirectory: false }],
    };
    const dist = makeDeployDistWithHtml(work);
    await expect(uploadDirectory(client, dist, 'dev', { force: true, dryRun: false, alwaysUploadGlbs: false }))
      .rejects.toThrow(/Failed to upload assets\/chunk-b\.js/);
    expect(slowFinished).toBe(true);
    expect(puts.some((p) => p.endsWith('.html'))).toBe(false);
    expect(deletes).toEqual([]);
  });
});

describe('runWithConcurrency — count and byte budget (plan-487 9.3)', () => {
  it('never exceeds the worker limit and runs items in parallel', async () => {
    let inFlight = 0;
    let peak = 0;
    const done: number[] = [];
    await runWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (n: number) => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      done.push(n);
    });
    expect(peak).toBe(3);
    expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it('holds the byte budget, and an item heavier than the budget runs alone', async () => {
    let inFlight = 0;
    let bytes = 0;
    let peakBytesWithSmall = 0;
    let bigRanAlone = true;
    const items = [10, 10, 10, 10, 100, 10, 10];
    await runWithConcurrency(items, 8, async (size: number) => {
      inFlight++;
      bytes += size;
      if (size === 100 && inFlight !== 1) bigRanAlone = false;
      if (size !== 100 && bytes > 100) bigRanAlone = false;
      if (size !== 100) peakBytesWithSmall = Math.max(peakBytesWithSmall, bytes);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      bytes -= size;
    }, { weight: (size: number) => size, maxInflightBytes: 25 });
    expect(bigRanAlone).toBe(true);
    expect(peakBytesWithSmall).toBe(20);
  });

  it('starts nothing new after a failure and rejects only once the running workers settled', async () => {
    const started: number[] = [];
    let slowSettled = false;
    const run = runWithConcurrency([1, 2, 3, 4, 5], 2, async (n: number) => {
      started.push(n);
      if (n === 1) { await new Promise((resolve) => setTimeout(resolve, 30)); slowSettled = true; return; }
      if (n === 2) throw new Error('boom');
    });
    await expect(run).rejects.toThrow('boom');
    expect(slowSettled).toBe(true);
    expect(started).toEqual([1, 2]);
  });

  it('uploadDirectory holds RV_DEPLOY_CONCURRENCY and RV_DEPLOY_MAX_INFLIGHT_BYTES against real fetches', async () => {
    const work = mkdtempSync(join(tmpdir(), 'rv487-budget-'));
    const previous = { c: process.env.RV_DEPLOY_CONCURRENCY, b: process.env.RV_DEPLOY_MAX_INFLIGHT_BYTES };
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const dist = join(work, 'dist');
      mkdirSync(join(dist, 'assets'), { recursive: true });
      for (let i = 0; i < 9; i++) writeFileSync(join(dist, 'assets', `chunk-${i}.js`), 'x'.repeat(10));
      writeFileSync(join(dist, 'assets', 'big.wasm'), 'w'.repeat(100));
      writeFileSync(join(dist, 'index.html'), '<html></html>');
      process.env.RV_DEPLOY_CONCURRENCY = '3';
      process.env.RV_DEPLOY_MAX_INFLIGHT_BYTES = '25';

      let inFlight = 0;
      let inFlightBytes = 0;
      let peakCount = 0;
      let peakSmallBytes = 0;
      let bigAlone = true;
      vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { method: string; body?: Buffer }): Promise<FetchReply> => {
        if (init.method === 'GET') return reply(404);
        const size = init.body?.length ?? 0;
        inFlight++;
        inFlightBytes += size;
        peakCount = Math.max(peakCount, inFlight);
        if (size === 100 && inFlight !== 1) bigAlone = false;
        if (size !== 100 && size > 0) peakSmallBytes = Math.max(peakSmallBytes, inFlightBytes);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight--;
        inFlightBytes -= size;
        return reply(201);
      }));
      const client = new BunnyClient({ region: 'storage.bunnycdn.com', zone: 'z', storageKey: 'K' }) as unknown as LooseClient;
      const result = await uploadDirectory(client, dist, 'dev', { force: false, dryRun: false, alwaysUploadGlbs: false });
      expect(result.uploaded).toBe(11);
      expect(peakCount).toBeGreaterThan(1);
      expect(peakCount).toBeLessThanOrEqual(3);
      expect(peakSmallBytes).toBeLessThanOrEqual(25);
      expect(bigAlone).toBe(true);
    } finally {
      if (previous.c === undefined) delete process.env.RV_DEPLOY_CONCURRENCY; else process.env.RV_DEPLOY_CONCURRENCY = previous.c;
      if (previous.b === undefined) delete process.env.RV_DEPLOY_MAX_INFLIGHT_BYTES; else process.env.RV_DEPLOY_MAX_INFLIGHT_BYTES = previous.b;
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('rejects a malformed RV_DEPLOY_CONCURRENCY before anything is listed or uploaded', async () => {
    const previous = process.env.RV_DEPLOY_CONCURRENCY;
    const work = mkdtempSync(join(tmpdir(), 'rv487-env-'));
    try {
      writeFileSync(join(work, 'index.html'), 'x');
      process.env.RV_DEPLOY_CONCURRENCY = 'eight';
      const listRecursive = vi.fn(async () => []);
      await expect(uploadDirectory({ listRecursive, putFile: async () => {}, deleteFile: async () => {} },
        work, 'dev', { force: true, dryRun: false, alwaysUploadGlbs: false })).rejects.toThrow(/RV_DEPLOY_CONCURRENCY/);
      expect(listRecursive).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.RV_DEPLOY_CONCURRENCY; else process.env.RV_DEPLOY_CONCURRENCY = previous;
      rmSync(work, { recursive: true, force: true });
    }
  });
});

type LooseClient = {
  deleteFile(path: string): Promise<void>;
  listRecursive(path: string): Promise<Array<{ rel: string; size: number }>>;
  putFile(bytes: Buffer, path: string): Promise<void>;
};
function testClient(waits: number[]): LooseClient {
  const options = { region: 'storage.bunnycdn.com', zone: 'z', storageKey: 'K', sleep: async (ms: number) => { waits.push(ms); } };
  return new BunnyClient(options as ConstructorParameters<typeof BunnyClient>[0]) as unknown as LooseClient;
}

describe('BunnyClient retry for delete and listing (plan-487 9.4, 9.5)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('deleteFile tolerates a 503 and succeeds on the second attempt', async () => {
    const statuses = [503, 200];
    const fetchMock = vi.fn(async () => reply(statuses.shift()!));
    vi.stubGlobal('fetch', fetchMock);
    const waits: number[] = [];
    await testClient(waits).deleteFile('dev/assets/old.js');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(waits).toHaveLength(1);
  });

  it('honours Retry-After on 429 instead of its own backoff', async () => {
    const statuses = [reply(429, '', { 'retry-after': '7' }), reply(201)];
    vi.stubGlobal('fetch', vi.fn(async () => statuses.shift()!));
    const waits: number[] = [];
    await testClient(waits).putFile(Buffer.from('x'), 'dev/a.js');
    expect(waits).toEqual([7000]);
  });

  it('deleteFile treats 404 as already deleted and gives up after three failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(404)));
    await testClient([]).deleteFile('dev/gone.js');
    const fetchMock = vi.fn(async () => reply(400, 'Unable to delete file'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(testClient([]).deleteFile('dev/legacy.glb')).rejects.toThrow(/Delete failed for dev\/legacy\.glb after 3 attempts: HTTP 400/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('listRecursive: 404 is an empty listing, a 500 throws after retries', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(404)));
    expect(await testClient([]).listRecursive('brand-new-prefix')).toEqual([]);
    const fetchMock = vi.fn(async () => reply(500, 'boom'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(testClient([]).listRecursive('dev')).rejects.toThrow(/Listing dev failed after 3 attempts: HTTP 500/);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('listRecursive: an auth failure throws at once, without retrying', async () => {
    const fetchMock = vi.fn(async () => reply(401, 'Unauthorized'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(testClient([]).listRecursive('dev')).rejects.toThrow(/after 1 attempt: HTTP 401/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('listRecursive: invalid JSON and a non-array body throw, also in a nested folder', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply(200, 'not json')));
    await expect(testClient([]).listRecursive('dev')).rejects.toThrow(/invalid JSON/);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (/\/dev\/$/.test(String(url))
      ? reply(200, [{ ObjectName: 'assets', IsDirectory: true }])
      : reply(200, { error: 'nope' }))));
    await expect(testClient([]).listRecursive('dev')).rejects.toThrow(/Listing dev\/assets returned object instead of an array/);
  });
});

describe('same-size change outside ALWAYS_UPLOAD_FILES is skipped — known gap R6 (plan-487 9.6)', () => {
  it('a same-size catalog.json ships since plan-508 (it carries the asset hashes), like project.json', () => {
    // plan-778 Phase 4: an external catalog (the bundled library catalog.json is gone) and
    // the library project manifest, which carries the same hashes as a project.json.
    const local = [
      { rel: 'catalogs/partner/catalog.json', size: 120, abs: '' },
      { rel: 'library/project.json', size: 90, abs: '' },
      { rel: 'project.json', size: 80, abs: '' },
      { rel: 'library/Belt.glb', size: 500, abs: '' },
    ];
    const remote = new Map([['catalogs/partner/catalog.json', 120], ['library/project.json', 90], ['project.json', 80], ['library/belt.glb', 500]]);
    const selected = selectFilesToUpload(local, remote, {});
    // The size-only diff (plan-487 R6) still skips a same-size binary that no catalog
    // hash flags — plan-508 closes that for catalogued files via `alwaysUploadRel`.
    expect(selected.map((f) => f.rel)).toEqual(['catalogs/partner/catalog.json', 'library/project.json', 'project.json']);
  });

  it('a same-size feature-chunks.json / features.json ships — chunk hashes change, the byte count does not (2026-10-23 /demo)', () => {
    const local = [
      { rel: 'feature-chunks.json', size: 4242, abs: '' },
      { rel: 'features.json', size: 900, abs: '' },
      { rel: 'assets/des.body-UPkK6sjH.js', size: 300, abs: '' },
    ];
    const remote = new Map([['feature-chunks.json', 4242], ['features.json', 900], ['assets/des.body-upkk6sjh.js', 300]]);
    const selected = selectFilesToUpload(local, remote, {});
    expect(selected.map((f) => f.rel)).toEqual(['feature-chunks.json', 'features.json']);
  });
});

describe('deployPublic — the real entry (plan-487 9.4, 9.7, 9.8)', () => {
  let work: string;
  const saved: Record<string, string | undefined> = {};
  const envKeys = ['RV_KEEP_STAGING', 'RV_SIGN_PRIVATE_KEY', 'RV_SEO', 'RV_PUBLIC_MODEL_PREFIX'];
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv487-entry-'));
    for (const key of envKeys) { saved[key] = process.env[key]; delete process.env[key]; }
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Net guard: this block drives the REAL deploy entry, so a test that forgets to arrange
    // its remote reaches Bunny for real. There is no global network block (no `setupFiles`
    // in vitest.node.config.ts), so the guard lives here: every unstubbed `fetch` throws
    // with the way out in the message. A test that stubs `fetch` itself simply replaces
    // this one, and `afterEach`'s `vi.unstubAllGlobals()` already cleans up either way.
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string }) => {
      throw new Error(`no network in tests: stub fetch explicitly, or use dryRun / skipProbe / a probe deps `
        + `(blocked ${init?.method ?? 'GET'} ${String(url)})`);
    }));
  });
  afterEach(() => {
    for (const key of envKeys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  });

  const cfg = { storageZone: 'z', region: 'storage.bunnycdn.com', storageKey: 'K', accountKey: 'A', pullZoneId: '42', remotePath: '', googleAnalyticsId: '', newsApiUrl: '' };

  //! A staging stand-in: creates the workspace (as the real producer would) and records `fast`.
  function stagingStub(calls: Array<{ fast: boolean }>, withDist: boolean) {
    return (options: { fast: boolean }) => {
      calls.push({ fast: options.fast });
      const workspaceRoot = mkdtempSync(join(work, 'rv-customer-workspace-'));
      const distDir = join(workspaceRoot, 'realvirtual-web', 'dist');
      if (withDist) {
        mkdirSync(join(distDir, 'assets'), { recursive: true });
        writeFileSync(join(distDir, 'index.html'), '<html><head></head><body></body></html>');
        writeFileSync(join(distDir, 'assets', 'app-new.js'), 'console.log(1)');
      }
      return { workspaceRoot, distDir };
    };
  }
  const leftovers = () => readdirSync(work).filter((name) => name.startsWith('rv-customer-workspace-'));

  it('sets fast only for /dev and /demo-beta, never for /demo or --root', async () => {
    const cases: Array<[Record<string, unknown>, boolean]> = [
      [{ path: 'dev', demo: true }, true],
      [{ path: 'demo-beta', demo: true, base: '/demo-beta/' }, true],
      [{ path: 'demo', demo: true, base: '/demo/' }, false],
      [{ path: null, root: true }, false],
    ];
    for (const [opts, expected] of cases) {
      const calls: Array<{ fast: boolean }> = [];
      await expect(deployPublic(cfg, { ...opts }, { releaseMarker: null, stageAndBuild: stagingStub(calls, false) }))
        .rejects.toThrow(/Filtered build output not found/);
      expect(calls).toEqual([{ fast: expected }]);
    }
    expect(fastBuildForPublicTarget('/dev/')).toBe(true);
    // Every one of those failures happened AFTER staging returned — the owner removed it.
    expect(leftovers()).toEqual([]);
  });

  it('a failing upload removes the staging directory; RV_KEEP_STAGING=1 keeps it', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { method: string }) => (
      init.method === 'GET' ? reply(404) : reply(500, 'storage down'))));
    const sleep = async () => {};
    await expect(deployPublic(cfg, { path: 'dev', demo: true }, { releaseMarker: null, stageAndBuild: stagingStub([], true), sleep }))
      .rejects.toThrow(/Failed to upload assets\/app-new\.js/);
    expect(leftovers()).toEqual([]);

    process.env.RV_KEEP_STAGING = '1';
    await expect(deployPublic(cfg, { path: 'dev', demo: true }, { releaseMarker: null, stageAndBuild: stagingStub([], true), sleep }))
      .rejects.toThrow(/Failed to upload/);
    expect(leftovers()).toHaveLength(1);
  });

  it('a permanently failing stale delete is counted, does not abort, and the purge still runs', async () => {
    const methods: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { method: string }) => {
      methods.push(`${init.method} ${String(url)}`);
      if (init.method === 'GET') {
        return /\/z\/dev\/$/.test(String(url))
          ? reply(200, [{ ObjectName: 'assets', IsDirectory: true }])
          : reply(200, [{ ObjectName: 'app-old.js', Length: 3, IsDirectory: false }]);
      }
      if (init.method === 'DELETE') return reply(400, 'Unable to delete file');
      return reply(init.method === 'PUT' ? 201 : 200);
    }));
    // The post-deploy probe (plan-508) would ask the real host; this test is about the delete path.
    // noSmoke: the post-deploy demo smoke (plan-503) has its own tests (bunny-deploy-smoke-gate).
    const probe = async () => ({ ok: true, findings: [], checks: [] });
    await deployPublic(cfg, { path: 'dev', demo: true, noSmoke: true }, { releaseMarker: null, stageAndBuild: stagingStub([], true), sleep: async () => {}, probe });

    expect(methods.filter((m) => m.startsWith('DELETE'))).toHaveLength(3);
    expect(methods.some((m) => m === 'POST https://api.bunny.net/pullzone/42/purgeCache')).toBe(true);
    const logged = (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toMatch(/1 stale file\(s\) could not be deleted/);
    expect(logged).toMatch(/all assets settled/);
    expect(leftovers()).toEqual([]);
  });
});

describe('demo projects deploy integration (plan-2331 9.3)', () => {
  let work: string;
  let privateRoot: string;
  let workspaceRoot: string;
  let distDir: string;
  let puts: string[];
  const { model, cfg, opts, okProbe, put, fixture, fakeGit, snapshot, deps, setup, cleanup } = createDemoDeployFixture();

  beforeEach(() => {
    ({ work, privateRoot, workspaceRoot, distDir, puts } = setup());
  });
  afterEach(cleanup);

  it.each([true, false])('demo=%s stages only into dist and leaves Private and staging sources unchanged', async (demo) => {
    const source = fixture();
    const before = snapshot(privateRoot);
    const git = fakeGit();
    await deployPublic(cfg, { ...opts, demo }, deps({ git }));
    expect(snapshot(privateRoot)).toEqual(before);
    expect(existsSync(join(workspaceRoot, 'realvirtual-web/projects'))).toBe(false);
    expect(existsSync(join(workspaceRoot, 'realvirtual-web/public/projects'))).toBe(false);
    expect(readFileSync(join(workspaceRoot, 'realvirtual-web/public/source.txt'), 'utf8')).toBe('staging source');
    expect(existsSync(join(distDir, 'projects'))).toBe(demo);
    expect(existsSync(join(distDir, 'demo-projects.json'))).toBe(demo);
    expect(git.mock.calls.length > 0).toBe(demo);
    if (demo) {
      //! Only staged byte metadata is refreshed; all authored fields survive.
      const stagedGlb = join(distDir, 'projects/sample-cell', model);
      const expected = JSON.parse(readFileSync(join(source, 'project.json'), 'utf8'));
      expected.documents[0] = { ...expected.documents[0], sha256: sha256Buffer(readFileSync(stagedGlb)),
        sizeBytes: statSync(stagedGlb).size, mtimeMs: Math.floor(statSync(stagedGlb).mtimeMs) };
      expect(JSON.parse(readFileSync(join(distDir, 'projects/sample-cell/project.json'), 'utf8'))).toEqual(expected);
      expect(readFileSync(join(distDir, 'projects/sample-cell', model))).toEqual(readFileSync(join(source, model)));
      expect(JSON.parse(readFileSync(join(distDir, 'demo-projects.json'), 'utf8')).projects[0].code).toBe('sample-cell');
    }
  });

  //! plan-2331 B10' (replaces "allowlist leaves projects/ untouched"): the allowlist and
  //! manifest guard still leave projects/ alone, and the devOnly pruning removes exactly
  //! the devOnly artefacts — none of them is uploaded, and the probe sees the pruned manifest.
  it('allowlist leaves projects/ untouched; devOnly pruning removes exactly the devOnly artefacts', async () => {
    const source = fixture();
    put(source, 'project.json', JSON.stringify({
      schemaVersion: 2, id: 'prj_sample', code: 'sample-cell', name: 'Sample project',
      distribution: { demo: true }, libraries: [], unknownField: { preserved: true },
      documents: [
        { id: 'doc_cell', name: 'Sample cell', path: model },
        { id: 'doc_variant', name: 'Sample variant', path: 'models/variant.glb', devOnly: true,
          thumbnail: '.thumbnails/doc_variant.1a2b3c4d.webp' },
      ],
      settings: { start: { document: 'doc_cell', mode: 'hmi' } },
    }));
    put(source, 'models/variant.glb', glbWithNodeExtras([{}]));
    put(source, '.thumbnails/doc_variant.1a2b3c4d.webp', 'preview');
    const probeCalls: string[] = [];
    const demoProbe = vi.fn(async (options: { baseUrl: string; distDir: string; plan: unknown }) => {
      const result = await probeDemoProjects({ ...options, fetchImpl: async (url: string, init: { method: string }) => {
        const rel = new URL(url).pathname.replace(/^\/dev\//, '');
        probeCalls.push(`${init.method} ${rel}`);
        return init.method === 'HEAD' ? reply(200) : reply(200, readFileSync(join(distDir, rel), 'utf8'));
      } });
      expect(result.findings).toEqual([]);
      return result;
    });
    await deployPublic(cfg, { ...opts, skipProbe: false }, deps({
      git: fakeGit(), probe: okProbe, probeDemoProjects: demoProbe,
    }));
    expect(demoProbe).toHaveBeenCalledOnce();
    const dest = join(distDir, 'projects/sample-cell');
    expect(collectLocalFiles(dest).map((f) => f.rel).sort()).toEqual([model, 'project.json']);
    expect(readFileSync(join(dest, model))).toEqual(readFileSync(join(source, model)));
    const shipped = JSON.parse(readFileSync(join(dest, 'project.json'), 'utf8'));
    expect(shipped.documents.map((d: { id: string }) => d.id)).toEqual(['doc_cell']);
    expect(shipped.unknownField).toEqual({ preserved: true });
    expect(existsSync(join(distDir, 'demo-realvirtual/models/DemoRealvirtual.glb'))).toBe(true);
    expect(puts).toContain(`projects/sample-cell/${model}`);
    expect(puts.filter((rel) => /variant/.test(rel))).toEqual([]);
    expect(probeCalls).toContain(`HEAD projects/sample-cell/${model}`);
    expect(probeCalls).toContain('GET projects/sample-cell/project.json');
    expect(probeCalls.filter((call) => /variant/.test(call))).toEqual([]);
  });

  it('a stubbed build without privateRoot uses an empty plan and always writes the empty list', async () => {
    await deployPublic(cfg, opts, deps({ privateRoot: undefined, git: () => { throw new Error('must not read Private'); } }));
    expect(existsSync(join(distDir, 'projects'))).toBe(false);
    expect(JSON.parse(readFileSync(join(distDir, 'demo-projects.json'), 'utf8'))).toEqual({ schemaVersion: 1, projects: [] });
  });

  it('dry-run preflights through deployPublic, reports project/files before staging, and writes nothing', async () => {
    fixture();
    const before = snapshot(work);
    const stage = vi.fn(() => {
      const output = vi.mocked(console.log).mock.calls.map((args) => String(args[0])).join('\n');
      expect(output).toContain('sample-cell');
      expect(output).toContain('project.json');
      expect(output).toContain(model);
      return { workspaceRoot, distDir };
    });
    const dependencies = deps({ stageAndBuild: stage });
    dependencies.generateFeatures.mockImplementation(() => { expect(dependencies.git).toHaveBeenCalled(); });
    await deployPublic(cfg, { ...opts, dryRun: true }, dependencies);
    expect(stage).toHaveBeenCalledOnce();
    expect(snapshot(work)).toEqual(before);
    expect(existsSync(distDir)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['dirty', 'git', 'extension'])('fail-closed %s preflight stops before features or build', async (failure) => {
    const source = fixture();
    if (failure === 'extension') put(source, 'support.html', '<html>source</html>');
    const dependencies = deps({ git: failure === 'git' ? () => ({ status: 1, stdout: '' }) : fakeGit(failure === 'dirty' ? ' M projects/sample-cell/project.json' : '') });
    const before = snapshot(work);
    await expect(deployPublic(cfg, { ...opts, dryRun: true }, dependencies)).rejects.toThrow(/Demo project/);
    expect(dependencies.generateFeatures).not.toHaveBeenCalled();
    expect(dependencies.stageAndBuild).not.toHaveBeenCalled();
    expect(snapshot(work)).toEqual(before);
  });

  it.each(['manifest differs', 'start missing'])('demo probe rejects after upload and before smoke: %s', async (failure) => {
    fixture();
    const release = vi.fn(async () => {});
    const runSmoke = vi.fn();
    const order: string[] = [];
    const demoProbe = vi.fn(async (options: { baseUrl: string; distDir: string; plan: unknown }) => {
      order.push('demo-probe');
      expect(release).not.toHaveBeenCalled();
      return probeDemoProjects({ ...options, sleep: async () => {}, fetchImpl: async (url: string, init: { method: string }) => {
        const rel = new URL(url).pathname.replace(/^\/dev\//, '');
        if (init.method === 'HEAD') return reply(failure === 'start missing' ? 404 : 200);
        return reply(200, failure === 'manifest differs' && rel.endsWith('/project.json') ? '{}' : readFileSync(join(distDir, rel), 'utf8'));
      } });
    });
    await expect(deployPublic(cfg, { ...opts, skipProbe: false, noSmoke: false }, deps({
      probe: async () => { order.push('assets-probe'); return okProbe(); },
      probeDemoProjects: demoProbe, runSmoke, acquireLock: async () => ({ release }),
    }))).rejects.toThrow(failure === 'manifest differs'
      ? /Post-deploy demo-project probe failed[\s\S]*project.json.*differs/
      : /Post-deploy demo-project probe failed[\s\S]*HEAD.*cell.glb.*404/);
    expect(order).toEqual(['assets-probe', 'demo-probe']);
    expect(runSmoke).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
    expect(puts).toContain('demo-projects.json');
  });

  it('skipProbe also skips the demo probe seam', async () => {
    fixture();
    const demoProbe = vi.fn();
    await deployPublic(cfg, opts, deps({ probeDemoProjects: demoProbe }));
    expect(demoProbe).not.toHaveBeenCalled();
  });

  it('zero projects makes no probe requests, even for the discovery list', async () => {
    const fetchImpl = vi.fn();
    expect(await probeDemoProjects({ baseUrl: 'https://example.test/dev/', distDir, plan: { projects: [] }, fetchImpl }))
      .toEqual({ ok: true, findings: [], checks: [] });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('probe derives the start path from the local manifest and verifies the list too', async () => {
    fixture();
    await deployPublic(cfg, opts, deps());
    const fetchImpl = vi.fn(async (url: string, init: { method: string }) => {
      const rel = new URL(url).pathname.replace(/^\/dev\//, '');
      return reply(200, init.method === 'HEAD' ? '' : readFileSync(join(distDir, rel), 'utf8'));
    });
    const options = { baseUrl: 'https://example.test/dev', distDir, plan: { projects: [{ code: 'sample-cell' }] }, fetchImpl };
    expect((await probeDemoProjects(options)).ok).toBe(true);
    expect(fetchImpl.mock.calls.map(([url, init]) => [init.method, url])).toEqual([
      ['GET', 'https://example.test/dev/projects/sample-cell/project.json'],
      ['HEAD', 'https://example.test/dev/projects/sample-cell/models/cell.glb'],
      ['GET', 'https://example.test/dev/demo-projects.json'],
    ]);
    put(distDir, 'projects/sample-cell/project.json', JSON.stringify({ documents: [{ id: 'doc_cell', path: model }], settings: { defaultModel: model } }));
    expect((await probeDemoProjects(options)).ok).toBe(true);
    fetchImpl.mockImplementation(async () => reply(200, 'stale'));
    expect((await probeDemoProjects({ ...options, sleep: async () => {} })).findings).toContain('demo-projects.json on the host differs from the build output');
  });

  it('last unmarked project is deleted; a failed project delete is counted and the empty list still uploads', async () => {
    fixture(false);
    const methods: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { method: string }) => {
      const path = new URL(url).pathname;
      methods.push(`${init.method} ${path}`);
      if (init.method === 'GET') {
        if (path === '/z/dev/') return reply(200, [
          { ObjectName: 'projects', IsDirectory: true },
          { ObjectName: 'download', IsDirectory: true },
          { ObjectName: '0123456789abcdef0123456789abcdef', IsDirectory: true },
        ]);
        if (path === '/z/dev/projects/') return reply(200, [{ ObjectName: 'old-cell', IsDirectory: true }]);
        if (path === '/z/dev/projects/old-cell/') return reply(200, [
          { ObjectName: 'project.json', Length: 2, IsDirectory: false },
          { ObjectName: 'cell.glb', Length: 3, IsDirectory: false },
        ]);
        return reply(200, [{ ObjectName: 'keep.json', Length: 2, IsDirectory: false }]);
      }
      if (init.method === 'DELETE' && path.endsWith('cell.glb')) return reply(400, 'Unable to delete file');
      return reply(201);
    }));
    await deployPublic(cfg, opts, deps());
    expect(methods.filter((m) => m.startsWith('DELETE'))).toEqual([
      'DELETE /z/dev/projects/old-cell/project.json',
      'DELETE /z/dev/projects/old-cell/cell.glb',
      'DELETE /z/dev/projects/old-cell/cell.glb',
      'DELETE /z/dev/projects/old-cell/cell.glb',
    ]);
    expect(methods).toContain('PUT /z/dev/demo-projects.json');
    expect(JSON.parse(readFileSync(join(distDir, 'demo-projects.json'), 'utf8')).projects).toEqual([]);
    expect(vi.mocked(console.log).mock.calls.map((args) => String(args[0])).join('\n')).toMatch(/1 stale file\(s\) could not be deleted/);
  });
});

describe('demo projects upload policy (plan-2331 F12)', () => {
  let work: string;
  const policy = {
    force: false, dryRun: false, alwaysUploadGlbs: false,
    managedTopLevel: DEMO_MANAGED_TOP_LEVEL,
    deferUntilLast: (rel: string) => /catalog\.json$/i.test(rel) || demoUploadRank(rel) > 0,
    deferOrder: demoUploadRank,
  };
  function put(rel: string, bytes: string | Uint8Array) {
    mkdirSync(dirname(join(work, rel)), { recursive: true });
    writeFileSync(join(work, rel), bytes);
  }
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv2331-upload-'));
    put('index.html', '<html></html>');
    put('projects/sample-cell/models/cell.glb', glbWithNodeExtras([{}]));
    put('projects/sample-cell/project.json', '{"name":"new"}');
    put('demo-projects.json', '{"schemaVersion":1,"projects":[{"code":"sample-cell","name":"Old","href":"projects/sample-cell/"}]}');
    put('catalog.json', '{"entries":[]}');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubEnv('RV_DEPLOY_CONCURRENCY', '2');
  });
  afterEach(() => {
    vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  });

  it('reuploads same-size changed lists/manifests, after project files and before index.html', async () => {
    const previousList = readFileSync(join(work, 'demo-projects.json'), 'utf8');
    put('demo-projects.json', previousList.replace('Old', 'New'));
    expect(isAlwaysUploadFile('demo-projects.json')).toBe(true);
    const puts: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { method: string }) => {
      if (init.method === 'GET') return reply(200, [
        { ObjectName: 'demo-projects.json', Length: Buffer.byteLength(previousList), IsDirectory: false },
      ]);
      if (init.method === 'PUT') puts.push(new URL(url).pathname.replace(/^\/z\/dev\//, ''));
      return reply(201);
    }));
    const client = new BunnyClient({ region: 'storage.bunnycdn.com', zone: 'z', storageKey: 'K', sleep: async () => {} } as ConstructorParameters<typeof BunnyClient>[0]) as unknown as Parameters<typeof uploadDirectory>[0];
    await uploadDirectory(client, work, 'dev', policy);
    expect(puts).toEqual([
      'projects/sample-cell/models/cell.glb', 'catalog.json',
      'projects/sample-cell/project.json', 'demo-projects.json', 'index.html',
    ]);
    const local = [{ rel: 'projects/sample-cell/project.json', size: 14, abs: '' }];
    expect(selectFilesToUpload(local, new Map([[local[0].rel, 14]]), {})).toEqual(local);
  });

  it('a failing GLB blocks every deferred manifest/list and HTML; retry completes in order', async () => {
    const puts: string[] = [];
    let fail = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { method: string }) => {
      if (init.method === 'GET') return reply(404);
      const rel = new URL(url).pathname.replace(/^\/z\/dev\//, '');
      if (init.method === 'PUT') puts.push(rel);
      return reply(fail && rel.endsWith('.glb') ? 500 : 201);
    }));
    const client = new BunnyClient({ region: 'storage.bunnycdn.com', zone: 'z', storageKey: 'K', sleep: async () => {} } as ConstructorParameters<typeof BunnyClient>[0]) as unknown as Parameters<typeof uploadDirectory>[0];
    await expect(uploadDirectory(client, work, 'dev', policy)).rejects.toThrow(/Failed to upload projects\/sample-cell\/models\/cell.glb/);
    expect(puts).toEqual(Array(3).fill('projects/sample-cell/models/cell.glb'));
    fail = false;
    puts.length = 0;
    await uploadDirectory(client, work, 'dev', policy);
    expect(puts).toEqual([
      'projects/sample-cell/models/cell.glb', 'catalog.json',
      'projects/sample-cell/project.json', 'demo-projects.json', 'index.html',
    ]);
  });

  it('sorts deferred files by rank stably and keeps the default order when no rank is supplied', async () => {
    put('second-catalog.json', '{}');
    const puts: string[] = [];
    const client = { listRecursive: async () => [], deleteFile: async () => {},
      putFile: async (_bytes: Buffer, rel: string) => { puts.push(rel.replace(/^dev\//, '')); } };
    const selected = collectLocalFiles(work).filter((file) => !file.rel.endsWith('.html')).map((file) => file.rel);
    const options = { ...policy, deferUntilLast: () => true, deferOrder: (rel: string) => rel.includes('catalog') ? 0 : 1 };
    await uploadDirectory(client, work, 'dev', options);
    expect(puts).toEqual([
      ...selected.filter((rel) => options.deferOrder(rel) === 0),
      ...selected.filter((rel) => options.deferOrder(rel) === 1), 'index.html',
    ]);
    puts.length = 0;
    const unranked = { ...options, deferOrder: undefined };
    await uploadDirectory(client, work, 'dev', unranked);
    expect(puts).toEqual([...selected, 'index.html']);
  });
});

describe('staging leak — four failure sites (plan-487 9.8)', () => {
  let work: string;
  const saved: Record<string, string | undefined> = {};
  const envKeys = ['RV_KEEP_STAGING', 'TEMP', 'TMP', 'TMPDIR'];
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv487-leak-'));
    for (const key of envKeys) saved[key] = process.env[key];
    delete process.env.RV_KEEP_STAGING;
    // Redirect os.tmpdir() into the fixture, so the check never looks at (or touches) the
    // machine's real temp folder.
    process.env.TEMP = work; process.env.TMP = work; process.env.TMPDIR = work;
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    for (const key of envKeys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  });
  const leftovers = () => readdirSync(work).filter((name) => name.startsWith('rv-customer-workspace-'));
  type StageAndBuild = (options: Record<string, unknown>, deps: Record<string, unknown>) => unknown;
  const stageWithDeps = stageAndBuild as unknown as StageAndBuild;
  const fakeStage = () => {
    const workspaceRoot = mkdtempSync(join(tmpdir(), 'rv-customer-workspace-'));
    return { workspaceRoot, coreRoot: join(workspaceRoot, 'realvirtual-web'), manifest: { rules: [] } };
  };
  const fakeBuild = (workspaceRoot: string) => ({ coreRoot: workspaceRoot, distDir: join(workspaceRoot, 'dist'), dryRun: false });

  it('checks promised app answers in the effective commercial demo staging before invoking Vite', () => {
    const build = vi.fn(fakeBuild);
    const demoPlan = { projects: [{ folder: 'DemoRobotics', libraryPlan: { appReferences: [{
      documentId: 'doc_dual_crx', document: 'dual-crx.glb', assetId: 'robots-fanuccrx-10ia-l', path: 'Robots/FanucCRX-10iA-L.glb',
    }] } }], trustedLibraryCodeKeys: ['a'.repeat(64)] };
    const stage = vi.fn((_options: Record<string, unknown>) => fakeStage());
    expect(() => stageWithDeps({ mode: 'demo', demoPlan }, { stage, build, assertTierLeak: () => {} }))
      .toThrow(/doc_dual_crx.*robots-fanuccrx-10ia-l.*omitted/);
    expect(stage.mock.calls[0][0]).toMatchObject({ trustedLibraryCodeKeys: ['a'.repeat(64)] });
    expect(build).not.toHaveBeenCalled(); expect(leftovers()).toEqual([]);
  });

  it('copying: a failure inside stageFilteredSourceTree removes its own temp directory', () => {
    expect(tmpdir()).toBe(work);
    const staging = () => stageFilteredSourceTree({
      coreRoot: join(work, 'no-such-core'),
      privateRoot: join(work, 'no-such-private'),
      profile: { tier: 'core', restrictedFeatures: [] },
    });
    expect(staging).toThrow();
    expect(leftovers()).toEqual([]);
    process.env.RV_KEEP_STAGING = '1';
    expect(staging).toThrow();
    expect(leftovers()).toHaveLength(1);
  });

  const sites: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
    ['tier check', { mode: 'demo' }, { assertTierLeak: () => { throw new Error('tier leak'); } }],
    ['build', { mode: 'demo' }, { assertTierLeak: () => {}, build: () => { throw new Error('vite failed'); } }],
    ['provenance', { mode: 'public' }, { build: fakeBuild, assertProvenance: () => { throw new Error('provenance mismatch'); } }],
  ];
  for (const [site, options, deps] of sites) {
    it(`${site}: stageAndBuild removes the staging directory the caller never received`, () => {
      expect(() => stageWithDeps(options, { stage: fakeStage, ...deps })).toThrow();
      expect(leftovers()).toEqual([]);
      process.env.RV_KEEP_STAGING = '1';
      expect(() => stageWithDeps(options, { stage: fakeStage, ...deps })).toThrow();
      expect(leftovers()).toHaveLength(1);
    });
  }

  it('the success path hands the directory over and forwards fast to the build', () => {
    let seenFast: unknown = null;
    const result = stageWithDeps({ mode: 'public', fast: true }, {
      stage: fakeStage,
      build: (root: string, opts: { fast: boolean }) => { seenFast = opts.fast; return { ...fakeBuild(root), cacheStatus: 'hit', cacheMethod: 'link', profileKey: 'abcdef123' }; },
      assertProvenance: () => {},
    }) as { workspaceRoot: string };
    expect(seenFast).toBe(true);
    expect(existsSync(result.workspaceRoot)).toBe(true);
    const logged = (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toMatch(/build-cache.*hit/);
  });
});

// ─── hosted-link customers — staged from the register, no git delivery ─────

describe('stageAndBuild — hosted-link customer', () => {
  type StageAndBuild = (options: Record<string, unknown>, deps: Record<string, unknown>) => unknown;
  const stageWithDeps = stageAndBuild as unknown as StageAndBuild;
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv-hosted-link-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  });
  const run = (owner: unknown) => {
    const staged: Record<string, unknown>[] = [];
    stageWithDeps({ mode: 'private', projectDir: join(work, 'private', 'projects', 'Kitchen'), dryRun: true }, {
      resolveOwner: () => owner,
      stage: (options: Record<string, unknown>) => {
        staged.push(options);
        return { workspaceRoot: work, coreRoot: join(work, 'realvirtual-web'), manifest: { rules: [] } };
      },
      build: (root: string) => ({ coreRoot: root, distDir: join(root, 'dist'), dryRun: true }),
      assertProvenance: () => {},
    });
    return staged[0];
  };

  it('takes tier, entitlements and project from the register and writes no workspace files', () => {
    const options = run({
      customer: 'kitchen', kind: 'development',
      delivery: { channel: 'hosted-link', tier: 'commercial', restrictedFeatures: ['agents'], projects: ['Kitchen'] },
    });
    expect(options.projectKey).toBe('Kitchen');
    expect(options.profile).toMatchObject({ tier: 'commercial', restrictedFeatures: ['agents'] });
    expect(options.delivery).toMatchObject({ customer: 'kitchen', channel: 'hosted-link', projects: ['Kitchen'] });
    expect(options.workspaceFiles).toBe(false);
  });

  it('builds as the customer delivery tier so a private-only policy entry is not stale (notices)', () => {
    const builds: Record<string, unknown>[] = [];
    stageWithDeps({ mode: 'private', projectDir: join(work, 'private', 'projects', 'Kitchen'), dryRun: true }, {
      resolveOwner: () => ({
        customer: 'kitchen', kind: 'development',
        delivery: { channel: 'hosted-link', tier: 'commercial', restrictedFeatures: [], projects: ['Kitchen'] },
      }),
      stage: () => ({ workspaceRoot: work, coreRoot: join(work, 'realvirtual-web'), manifest: { rules: [] } }),
      build: (root: string, options: Record<string, unknown>) => { builds.push(options); return { coreRoot: root, distDir: join(root, 'dist'), dryRun: true }; },
      assertProvenance: () => {},
    });
    expect(builds[0].noticesTier).toBe('commercial');
  });

  it('a git-workspace customer still resolves through its delivery config', () => {
    // loadDeliveryConfig is not stubbed: with no register in the fixture it throws, which proves
    // the git-workspace owner was NOT short-circuited by the hosted-link branch.
    expect(() => run({
      customer: 'repo', kind: 'development',
      delivery: { channel: 'git-workspace', tier: 'commercial', restrictedFeatures: [], projects: ['Kitchen'] },
    })).toThrow();
  });
});

// ─── plan-488 §9 A — the publish lock inside deployPublic ──────────────────

describe.skipIf(process.platform !== 'win32')('deployPublic — publish lock (plan-488 §9 A)', () => {
  type Lock = { name: string; release(): Promise<void> };
  type Acquire = (name: string, options?: Record<string, unknown>) => Promise<Lock>;
  const acquire = acquirePublishLock as Acquire;
  type Deploy = (cfg: Record<string, unknown>, opts: Record<string, unknown>, deps?: Record<string, unknown>) => Promise<void>;
  // The post-deploy probe (plan-508) would GET the public host through the stubbed fetch and
  // add requests to `events`; these tests are about the lock window, so it answers "ok".
  // noSmoke by default: the post-deploy demo smoke (plan-503, inside the same lock) has its
  // own tests in bunny-deploy-smoke-gate.node.test.ts.
  const okProbe = async () => ({ ok: true, findings: [], checks: [] });
  const deploy: Deploy = (cfg, opts, deps) => (deployPublic as Deploy)(cfg, { noSmoke: true, ...opts }, { releaseMarker: null, probe: okProbe, ...deps });
  const lockName = publishLockName as (zone: string, prefix: string) => string;

  let work: string;
  // A zone name unique to this run: the lock names derived from it can never meet a real
  // `rv-publish-<zone>:…` lock of a deploy running on this machine.
  let zone: string;
  let cfg: Record<string, string>;
  const saved: Record<string, string | undefined> = {};
  const envKeys = ['RV_KEEP_STAGING', 'RV_SIGN_PRIVATE_KEY', 'RV_SEO', 'RV_PUBLIC_MODEL_PREFIX', 'RV_SEO_CANONICAL_PATH',
    'RV_DEPLOY_LOCK_TIMEOUT_SECONDS', 'RV_DEPLOY_PREPUBLISH_TIMEOUT_SECONDS', 'RV_DEPLOY_LOCK'];
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rv488-lock-'));
    zone = `z488-${process.pid}-${randomBytes(4).toString('hex')}`;
    cfg = { storageZone: zone, region: 'storage.bunnycdn.com', storageKey: 'K', accountKey: 'A', pullZoneId: '42', remotePath: '', googleAnalyticsId: '', newsApiUrl: '' };
    for (const key of envKeys) { saved[key] = process.env[key]; delete process.env[key]; }
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    for (const key of envKeys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
  });

  //! Staging stand-in producing a dist whose index.html references exactly one asset.
  function staging(asset: string) {
    return () => {
      const workspaceRoot = mkdtempSync(join(work, 'rv-customer-workspace-'));
      const distDir = join(workspaceRoot, 'realvirtual-web', 'dist');
      mkdirSync(join(distDir, 'assets'), { recursive: true });
      writeFileSync(join(distDir, 'index.html'), `<html><head></head><body><script src="assets/${asset}"></script></body></html>`);
      writeFileSync(join(distDir, 'assets', asset), `console.log(${JSON.stringify(asset)})`);
      return { workspaceRoot, distDir };
    };
  }

  //! An in-memory storage zone behind a stubbed fetch. `fail(method, path)` returns an HTTP
  //! status to answer instead, or null. `events` records every request in order.
  function storage(fail: (method: string, path: string) => number | null = () => null) {
    const files = new Map<string, string>();
    const events: string[] = [];
    const host = `https://storage.bunnycdn.com/${zone}/`;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: { method: string; body?: Buffer }) => {
      const u = String(url);
      if (u.startsWith('https://api.bunny.net/')) {
        events.push('PURGE');
        const status = fail('PURGE', '');
        if (status === -1) throw new Error('network down');
        return reply(status ?? 200);
      }
      const path = decodeURIComponent(u.slice(host.length));
      events.push(`${init.method} ${path}`);
      const status = fail(init.method, path);
      if (status !== null) return reply(status, 'injected failure');
      if (init.method === 'GET') {
        const dir = path;
        const children = new Map<string, { ObjectName: string; IsDirectory: boolean; Length: number }>();
        for (const [key, content] of files) {
          if (!key.startsWith(dir)) continue;
          const rest = key.slice(dir.length);
          const [head, ...tail] = rest.split('/');
          children.set(head, tail.length ? { ObjectName: head, IsDirectory: true, Length: 0 } : { ObjectName: head, IsDirectory: false, Length: content.length });
        }
        return children.size ? reply(200, [...children.values()]) : reply(404);
      }
      if (init.method === 'PUT') { files.set(path, String(init.body ?? '')); return reply(201); }
      if (init.method === 'DELETE') { files.delete(path); return reply(200); }
      return reply(200);
    }));
    return { files, events };
  }

  const fetchCalls = () => (globalThis.fetch as unknown as { mock: { calls: unknown[] } }).mock.calls.length;
  const lockIsFree = async (prefix: string) => {
    const lock = await acquire(lockName(zone, prefix), { timeoutMs: 0 });
    await lock.release();
    return true;
  };
  const noSleep = async () => {};

  it('names the lock rv-publish-<zone>:<prefix> — /dev and /demo are different locks', () => {
    expect(lockName('realvitual-web', '/dev/')).toBe('rv-publish-realvitual-web:dev');
    expect(lockName('Zone', 'Demo')).toBe('rv-publish-zone:demo');
    expect(lockName('zone', '')).toBe('rv-publish-zone:');
  });

  it.each([
    { demo: true, path: 'demo' }, { demo: true, path: 'demo-beta' },
    { demo: true, path: 'dev' }, { demo: false, path: 'community' },
  ])('writes the sharing default only for demo publish: %j', async ({ demo, path }) => {
    const { files } = storage();
    const stage = staging('share-default.js');
    await deploy(cfg, { path, demo }, {
      stageAndBuild: () => {
        const filtered = stage();
        writeFileSync(join(filtered.distDir, 'settings.json'), '{"connectChannel":"stable"}');
        return filtered;
      },
      sleep: noSleep,
    });
    const settings = JSON.parse(files.get(`${path}/settings.json`)!);
    expect(settings.connectChannel).toBe('stable');
    if (demo) expect(settings.share).toEqual({ default: true });
    else expect(settings).not.toHaveProperty('share');
  });

  // Thomas 2026-11-27, legal sign-off ("Ja darf sie"): deferred terms only on the public demo.
  it.each([
    { demo: true, path: 'demo', expected: true }, { demo: true, path: 'demo-beta', expected: false },
    { demo: true, path: 'dev', expected: false }, { demo: false, path: 'community', expected: false },
  ])('writes termsOnFirstAction only for the public demo target: %j', async ({ demo, path, expected }) => {
    const { files } = storage();
    const stage = staging('terms-first-action.js');
    await deploy(cfg, { path, demo, ...(path === 'demo' ? { base: '/demo/' } : {}) }, {
      stageAndBuild: () => {
        const filtered = stage();
        writeFileSync(join(filtered.distDir, 'settings.json'), '{"connectChannel":"stable"}');
        return filtered;
      },
      sleep: noSleep,
    });
    const settings = JSON.parse(files.get(`${path}/settings.json`)!);
    expect(settings.connectChannel).toBe('stable');
    if (expected) expect(settings.termsOnFirstAction).toBe(true);
    else expect(settings).not.toHaveProperty('termsOnFirstAction');
  });

  it('a successful deploy holds the lock from before the listing to after the purge', async () => {
    const { events } = storage();
    const deps = {
      stageAndBuild: staging('app-a.js'),
      sleep: noSleep,
      acquireLock: async (name: string, options: Record<string, unknown>) => {
        const lock = await acquire(name, options);
        events.push('LOCKED');
        return { name, release: async () => { events.push('RELEASED'); await lock.release(); } };
      },
    };
    await deploy(cfg, { path: 'dev', demo: true }, deps);
    expect(events[0]).toBe('LOCKED');
    expect(events[1]).toBe('GET dev/');
    expect(events.at(-2)).toBe('PURGE');
    expect(events.at(-1)).toBe('RELEASED');
    expect(await lockIsFree('dev')).toBe(true);
  });

  const failurePaths: Array<[string, string, Record<string, unknown>, (method: string, path: string) => number | null, RegExp | null]> = [
    ['listing', 'dev', { path: 'dev', demo: true }, (m, p) => (m === 'GET' && p === 'dev/' ? 500 : null), /Listing .* failed/],
    ['upload', 'dev', { path: 'dev', demo: true }, (m) => (m === 'PUT' ? 500 : null), /Failed to upload/],
    ['root robots.txt (/demo, SEO canonical)', 'demo', { path: 'demo', demo: true, base: '/demo/' }, (m, p) => (m === 'PUT' && p === 'robots.txt' ? 500 : null), /Upload failed/],
    ['purge (HTTP 500 — non-fatal)', 'dev', { path: 'dev', demo: true }, (m) => (m === 'PURGE' ? 500 : null), null],
    ['purge (network error — non-fatal)', 'dev', { path: 'dev', demo: true }, (m) => (m === 'PURGE' ? -1 : null), null],
    ['--no-purge', 'dev', { path: 'dev', demo: true, noPurge: true }, () => null, null],
  ];
  for (const [label, prefix, opts, fail, error] of failurePaths) {
    it(`releases the lock on the ${label} path — a new acquisition succeeds afterwards`, async () => {
      const { events } = storage(fail);
      const run = deploy(cfg, { ...opts }, { stageAndBuild: staging('app-a.js'), sleep: noSleep });
      if (error) await expect(run).rejects.toThrow(error);
      else await run;
      if (label.startsWith('root robots')) expect(events).toContain('PUT robots.txt');
      if (label === '--no-purge') expect(events).not.toContain('PURGE');
      expect(await lockIsFree(prefix)).toBe(true);
    });
  }

  it('a lock that stays busy aborts BEFORE any remote access (RV_DEPLOY_LOCK_TIMEOUT_SECONDS)', async () => {
    storage();
    const held = await acquire(lockName(zone, 'dev'), { timeoutMs: 0 });
    try {
      process.env.RV_DEPLOY_LOCK_TIMEOUT_SECONDS = '0';
      await expect(deploy(cfg, { path: 'dev', demo: true }, { stageAndBuild: staging('app-a.js'), sleep: noSleep }))
        .rejects.toThrow(/held by another process/);
      expect(fetchCalls()).toBe(0);

      process.env.RV_DEPLOY_LOCK_TIMEOUT_SECONDS = '1';
      const started = Date.now();
      await expect(deploy(cfg, { path: 'dev', demo: true }, { stageAndBuild: staging('app-a.js'), sleep: noSleep, lockPollMs: 100 }))
        .rejects.toThrow(/held by another process/);
      expect(Date.now() - started).toBeGreaterThanOrEqual(900);
      expect(fetchCalls()).toBe(0);
      const logged = (console.log as unknown as { mock: { calls: unknown[][] } }).mock.calls.map((c) => String(c[0])).join('\n');
      expect(logged).toContain(`waiting for publish lock ${lockName(zone, 'dev')}`);
    } finally {
      await held.release();
    }
  });

  it('a staging/build overrun ends the deploy before the lock and before any remote access (plan-488 §2.8)', async () => {
    storage();
    process.env.RV_DEPLOY_PREPUBLISH_TIMEOUT_SECONDS = '900';
    const clock = [0, 16 * 60 * 1000];
    const acquireLock = vi.fn(acquire);
    await expect(deploy(cfg, { path: 'dev', demo: true }, {
      stageAndBuild: staging('app-a.js'), sleep: noSleep, now: () => clock.shift() ?? 16 * 60 * 1000, acquireLock,
    })).rejects.toThrow(/over the limit of 900 s/);
    expect(acquireLock).not.toHaveBeenCalled();
    expect(fetchCalls()).toBe(0);
    expect(await lockIsFree('dev')).toBe(true);
  });

  it('rejects a malformed RV_DEPLOY_LOCK_TIMEOUT_SECONDS before any remote access', async () => {
    storage();
    process.env.RV_DEPLOY_LOCK_TIMEOUT_SECONDS = 'soon';
    await expect(deploy(cfg, { path: 'dev', demo: true }, { stageAndBuild: staging('app-a.js'), sleep: noSleep }))
      .rejects.toThrow(/RV_DEPLOY_LOCK_TIMEOUT_SECONDS/);
    expect(fetchCalls()).toBe(0);
  });

  it('interleaving: two concurrent deploys to /dev never overlap — the second lists only after the first purged', async () => {
    const { files, events } = storage();
    const tagged = (tag: string) => async (name: string, options: Record<string, unknown>) => {
      const lock = await acquire(name, { ...options, pollMs: 20 });
      events.push(`${tag}:LOCKED`);
      return { name, release: async () => { events.push(`${tag}:RELEASED`); await lock.release(); } };
    };
    await Promise.all([
      deploy(cfg, { path: 'dev', demo: true }, { stageAndBuild: staging('app-a.js'), sleep: noSleep, acquireLock: tagged('A') }),
      deploy(cfg, { path: 'dev', demo: true }, { stageAndBuild: staging('app-b.js'), sleep: noSleep, acquireLock: tagged('B') }),
    ]);

    // Every remote request sits inside exactly one lock window, and the windows do not overlap.
    let owner: string | null = null;
    const windows: string[] = [];
    for (const event of events) {
      const marker = /^([AB]):(LOCKED|RELEASED)$/.exec(event);
      if (marker) {
        if (marker[2] === 'LOCKED') { expect(owner).toBeNull(); owner = marker[1]; windows.push(owner); }
        else { expect(owner).toBe(marker[1]); owner = null; }
        continue;
      }
      expect(owner, `request outside a lock window: ${event}`).not.toBeNull();
    }
    expect(windows.sort()).toEqual(['A', 'B']);
    const firstWindowEnd = events.findIndex((e) => /:RELEASED$/.test(e));
    const secondListing = events.findIndex((e, i) => i > firstWindowEnd && e === 'GET dev/');
    expect(events.slice(0, firstWindowEnd).lastIndexOf('PURGE')).toBeGreaterThan(-1);
    expect(secondListing).toBeGreaterThan(firstWindowEnd);

    // The final state is consistent: index.html references an asset that exists.
    const html = files.get('dev/index.html') ?? '';
    const referenced = /src="(assets\/[^"]+)"/.exec(html)?.[1];
    expect(referenced).toBeTruthy();
    expect(files.has(`dev/${referenced}`)).toBe(true);
    expect(await lockIsFree('dev')).toBe(true);
  });

  it('/dev and /demo do not block each other', async () => {
    storage();
    const heldDemo = await acquire(lockName(zone, 'demo'), { timeoutMs: 0 });
    try {
      process.env.RV_DEPLOY_LOCK_TIMEOUT_SECONDS = '0';
      await deploy(cfg, { path: 'dev', demo: true }, { stageAndBuild: staging('app-a.js'), sleep: noSleep });
    } finally {
      await heldDemo.release();
    }
    const heldDev = await acquire(lockName(zone, 'dev'), { timeoutMs: 0 });
    try {
      process.env.RV_SEO = '0';
      await deploy(cfg, { path: 'demo', demo: true, base: '/demo/' }, { stageAndBuild: staging('app-a.js'), sleep: noSleep });
    } finally {
      await heldDev.release();
    }
  });
});

// ─── Build metadata handed to the staged build (version line) ────────────
//
// A deploy does not compile the repository, it compiles a FILTERED STAGING TREE — and that
// tree carries no `.git`. vite.config.ts asks git for build number, commit and commit date,
// so every one of those calls fell back there and the delivered bundle claimed "web build 0"
// with no commit and today's date instead of the commit's. runBuild() closes that gap: it
// reads the values in the SOURCE repository and hands them to the build as environment.

describe('build metadata for the staged build', () => {
  let work: string;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'rv-build-meta-')); });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(work, { recursive: true, force: true });
  });

  //! The smallest thing runBuild() accepts as a workspace, plus a runner that records the
  //! environment the build was actually given (rather than what runBuild intended).
  function stagedWorkspace() {
    const workspaceRoot = join(work, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(join(workspaceRoot, 'package.json'), '{"name":"staged-fixture","version":"1.0.0"}');
    writeFileSync(join(workspaceRoot, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
    const envs: Record<string, string | undefined>[] = [];
    const npmRunner = (args: string[], options: { cwd: string; env?: Record<string, string | undefined> }) => {
      if (args.join(' ') === 'run build') {
        envs.push({ ...(options.env ?? {}) });
        mkdirSync(join(options.cwd, 'dist'), { recursive: true });
        writeFileSync(join(options.cwd, 'dist', 'app.js'), 'built');
      }
    };
    return { workspaceRoot, envs, npmRunner };
  }

  //! A throwaway git repository with exactly one commit — the stand-in for the source checkout.
  function gitSourceRepo() {
    const root = join(work, 'source');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'README.md'), 'fixture source repo');
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    execFileSync('git', ['add', '-A'], { cwd: root });
    execFileSync('git', [
      '-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture',
      '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'fixture commit',
    ], { cwd: root });
    return root;
  }

  const clearInheritedMetadata = () => {
    for (const key of ['RV_WEB_BUILD', 'RV_COMMIT', 'RV_BUILD_DATE', 'RV_BUILD_TIME']) vi.stubEnv(key, '');
  };

  it('passes build number, commit, commit date and build time from the SOURCE repo', () => {
    const { workspaceRoot, envs, npmRunner } = stagedWorkspace();
    const sourceRoot = gitSourceRepo();
    clearInheritedMetadata();

    runBuild(workspaceRoot, { npmRunner, sourceRoot });

    expect(envs).toHaveLength(1);
    const env = envs[0];
    const git = (args: string[]) => execFileSync('git', args, { cwd: sourceRoot, encoding: 'utf8' }).trim();
    expect(env.RV_WEB_BUILD).toBe(git(['rev-list', '--count', 'HEAD']));
    expect(env.RV_COMMIT).toBe(git(['rev-parse', '--short', 'HEAD']));
    expect(env.RV_BUILD_DATE).toBe(git(['log', '-1', '--format=%cd', '--date=short']));
    // Local time to the minute — no seconds and no time-zone suffix.
    expect(env.RV_BUILD_TIME).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
  });

  it('passes only the build time when the source root is not a git repository', () => {
    const { workspaceRoot, envs, npmRunner } = stagedWorkspace();
    const sourceRoot = join(work, 'not-a-repo');
    mkdirSync(sourceRoot, { recursive: true });
    clearInheritedMetadata();

    runBuild(workspaceRoot, { npmRunner, sourceRoot });

    const env = envs[0];
    expect(env.RV_BUILD_TIME).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    // Nothing invented: without git the three git-derived values stay absent, and
    // vite.config.ts falls back exactly as it did before this change.
    expect(env.RV_WEB_BUILD).toBeFalsy();
    expect(env.RV_COMMIT).toBeFalsy();
    expect(env.RV_BUILD_DATE).toBeFalsy();
  });

  it('keeps a metadata value the caller already set in the environment', () => {
    const { workspaceRoot, envs, npmRunner } = stagedWorkspace();
    const sourceRoot = gitSourceRepo();
    vi.stubEnv('RV_WEB_BUILD', '9999');
    vi.stubEnv('RV_BUILD_TIME', '2026-09-17 21:34');

    runBuild(workspaceRoot, { npmRunner, sourceRoot });

    const env = envs[0];
    expect(env.RV_WEB_BUILD).toBe('9999');
    expect(env.RV_BUILD_TIME).toBe('2026-09-17 21:34');
    // What nobody pinned still comes from the repository.
    expect(env.RV_COMMIT).toBe(
      execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: sourceRoot, encoding: 'utf8' }).trim(),
    );
  });
});

/**
 * Every relative import of a staged core script resolves inside the staged tree.
 *
 * plan-508 made `build-local-library-catalog.mjs` import `./lib/rv-hash.mjs`, but
 * the staging copies scripts only from the allowlist `CORE_SCRIPT_FILES` in
 * `_workspace-lib.mjs`, which nobody extended — so every public deploy (release,
 * /demo, the /dev watcher) died in the staged build with ERR_MODULE_NOT_FOUND.
 * This stages the REAL scripts of the repository through the REAL staging and
 * follows each relative `import` / `export … from` recursively, so the next
 * forgotten helper fails here and not in the deploy.
 *
 * The walk also starts at the staged ROOT configs (`CORE_FILES`: `vite.config.ts`,
 * `vitest.node.config.ts`, …) and follows their `./scripts/…` imports: plan-508 made
 * `vite.config.ts` import `./scripts/lib/rv-fs.mjs`, and the second hotfix found the
 * staged `vite build` dying on exactly that edge after the first one was fixed.
 */
describe('staged core scripts carry their relative imports (plan-508 hotfix)', () => {
  const REPO = resolve(__dirname, '..');
  const RELATIVE_SPECIFIERS = [
    /\bfrom\s*['"](\.\.?\/[^'"]+)['"]/g,
    /\bimport\s*\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g,
    /\bimport\s*['"](\.\.?\/[^'"]+)['"]/g,
  ];
  // Root files the staging copies (CORE_FILES) that can import from scripts/.
  const ROOT_CONFIGS = ['vite.config.ts', 'vitest.config.ts', 'vitest.node.config.ts'];
  let work: string;
  let stagedRoot: string | null = null;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'rvstage-scripts-')); });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
    if (stagedRoot) rmSync(stagedRoot, { recursive: true, force: true });
    stagedRoot = null;
  });

  function relativeImports(file: string): string[] {
    const code = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const found: string[] = [];
    for (const pattern of RELATIVE_SPECIFIERS) {
      for (const match of code.matchAll(pattern)) found.push(match[1]);
    }
    return found;
  }

  function mjsFilesUnder(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) mjsFilesUnder(path, out);
      else if (entry.name.endsWith('.mjs')) out.push(path);
    }
    return out;
  }

  it('every file a staged script imports by a relative path is staged too', () => {
    const core = join(work, 'core');
    const privateRoot = join(work, 'private');
    mkdirSync(privateRoot, { recursive: true });
    const write = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    write(join(core, 'src', 'main.ts'), 'export {};');
    write(join(core, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: {} } }));
    write(join(core, 'recipes', 'kinematize-cad-import.md'), '# recipe fixture\n');
    write(join(core, 'public', 'settings.json'), '{}');
    // The real scripts/ tree, so the allowlist is checked against what the scripts
    // actually import today, not against a fixture that agrees with it by design.
    cpSync(join(REPO, 'scripts'), join(core, 'scripts'), { recursive: true });
    // The real root configs too: vite.config.ts reaches into scripts/ at config-load time.
    for (const name of ROOT_CONFIGS) {
      if (existsSync(join(REPO, name))) cpSync(join(REPO, name), join(core, name));
    }

    const staged = stageFilteredSourceTree({
      coreRoot: core,
      privateRoot,
      profile: { tier: 'core', restrictedFeatures: [] },
      includePublicDemoContent: true,
    });
    stagedRoot = staged.workspaceRoot;

    const stagedScripts = join(staged.coreRoot, 'scripts');
    const queue = mjsFilesUnder(stagedScripts);
    expect(queue.length).toBeGreaterThan(0);
    const seen = new Set<string>();
    const missing: string[] = [];
    let followed = 0;
    // Staged root configs: only their ./scripts/ edges are checked here — src/ is a
    // fixture stub in this test, and the staging copies src/ wholesale anyway.
    const stagedRootConfigs = ROOT_CONFIGS.filter((name) => existsSync(join(staged.coreRoot, name)));
    expect(stagedRootConfigs).toContain('vite.config.ts');
    for (const name of stagedRootConfigs) {
      for (const specifier of relativeImports(join(staged.coreRoot, name))) {
        if (!specifier.startsWith('./scripts/')) continue;
        followed++;
        const target = resolve(staged.coreRoot, specifier);
        if (!existsSync(target)) missing.push(`${name} -> ${specifier}`);
        else if (/.m?js$/.test(target)) queue.push(target);
      }
    }
    while (queue.length > 0) {
      const file = queue.shift()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const specifier of relativeImports(file)) {
        followed++;
        const target = resolve(dirname(file), specifier);
        // plan-778: a `scripts → src` edge lands in src/, which the staging copies
        // WHOLESALE — but src/ is a stub in this fixture. Such a target must exist in the
        // real src/ (the 'scripts → src edges' test pins it as self-contained).
        const stagedSrc = join(staged.coreRoot, 'src');
        if (target.startsWith(stagedSrc + sep)) {
          if (!existsSync(join(REPO, 'src', target.slice(stagedSrc.length + 1)))) {
            missing.push(`${file.slice(staged.coreRoot.length + 1)} -> ${specifier}`);
          }
          continue;
        }
        if (!existsSync(target)) {
          missing.push(`${file.slice(staged.coreRoot.length + 1)} -> ${specifier}`);
        } else if (/\.m?js$/.test(target)) {
          queue.push(target);
        }
      }
    }
    expect(missing).toEqual([]);
    // Not vacuous: build-local-library-catalog.mjs -> ./lib/rv-hash.mjs is followed.
    expect(followed).toBeGreaterThan(0);
    expect(existsSync(join(stagedScripts, 'lib', 'rv-hash.mjs'))).toBe(true);
    // And vite.config.ts -> ./scripts/lib/rv-fs.mjs (plan-508, second hotfix).
    expect(existsSync(join(stagedScripts, 'lib', 'rv-fs.mjs'))).toBe(true);
  });
});

/**
 * plan-637 Phase 6: the staged build packs the Isaac Sim extension download from
 * `integrations/omniverse-kit` (scripts/_rv-livesync-extension.mjs). The staging must carry that
 * folder — without its pytest suite and Python bytecode — or every staged deploy loses the download.
 */
describe('staged core carries the Isaac Sim extension (plan-637 Phase 6)', () => {
  const REPO = resolve(__dirname, '..');
  let work: string;
  let stagedRoot: string | null = null;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'rvstage-livesync-')); });
  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
    if (stagedRoot) rmSync(stagedRoot, { recursive: true, force: true });
    stagedRoot = null;
  });

  it('stages integrations/omniverse-kit without tests/ and bytecode; the download resolves there', async () => {
    const core = join(work, 'core');
    const privateRoot = join(work, 'private');
    mkdirSync(privateRoot, { recursive: true });
    const write = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    write(join(core, 'src', 'main.ts'), 'export {};');
    write(join(core, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: {} } }));
    write(join(core, 'recipes', 'kinematize-cad-import.md'), '# recipe fixture');
    write(join(core, 'public', 'settings.json'), '{}');
    cpSync(join(REPO, 'scripts'), join(core, 'scripts'), { recursive: true });
    // The real integration, plus the debris a local pytest run leaves behind.
    const kit = join(core, 'integrations', 'omniverse-kit');
    cpSync(join(REPO, 'integrations', 'omniverse-kit'), kit, { recursive: true });
    write(join(kit, 'exts', 'realvirtual.livesync', 'realvirtual', 'livesync', '__pycache__', 'server.cpython-310.pyc'), 'x');
    write(join(kit, 'tests', '__pycache__', 'test_protocol.cpython-310.pyc'), 'x');

    const staged = stageFilteredSourceTree({
      coreRoot: core,
      privateRoot,
      profile: { tier: 'core', restrictedFeatures: [] },
      includePublicDemoContent: true,
    });
    stagedRoot = staged.workspaceRoot;

    const stagedKit = join(staged.coreRoot, 'integrations', 'omniverse-kit');
    expect(existsSync(join(stagedKit, 'exts', 'realvirtual.livesync', 'config', 'extension.toml'))).toBe(true);
    expect(existsSync(join(stagedKit, 'exts', 'realvirtual.livesync', 'realvirtual', 'livesync', 'server.py'))).toBe(true);
    expect(existsSync(join(stagedKit, 'run_isaac_sim_with_realvirtual.bat'))).toBe(true);
    expect(existsSync(join(stagedKit, 'run_isaac_sim_nvidia_only.bat'))).toBe(true);
    expect(existsSync(join(stagedKit, 'README.md'))).toBe(true);
    expect(existsSync(join(stagedKit, 'tests'))).toBe(false);
    expect(existsSync(join(stagedKit, 'exts', 'realvirtual.livesync', 'realvirtual', 'livesync', '__pycache__'))).toBe(false);
    // What the staged vite.config.ts will define: the same download as the source tree.
    const { livesyncClientInfo, buildLivesyncZip } = await import('../scripts/_rv-livesync-extension.mjs');
    expect(livesyncClientInfo(staged.coreRoot)).not.toBeNull();
    expect(livesyncClientInfo(staged.coreRoot)).toEqual(livesyncClientInfo(REPO));
    expect(buildLivesyncZip(stagedKit).entries).toEqual(buildLivesyncZip(join(REPO, 'integrations', 'omniverse-kit')).entries);
  });
});

/**
 * plan-551 F17: `scripts/lib/rv-cinematic-frames.mjs` re-exports the shared cinematic manifest
 * module from `src/core/engine/rv-cinematic-manifest.mjs` — the first `scripts → src` edge.
 * The staging copies `src/` wholesale, so such an edge resolves in a staged workspace as long as
 * its target exists and stays self-contained (no imports of its own that would drag a script-only
 * or Node-only module into the browser bundle). The CLI that uses it (`rv-record-video.mjs`) is
 * not part of `CORE_SCRIPT_FILES`, i.e. not staged into customer workspaces at all.
 *
 * "Self-contained" is judged over the target's whole import CLOSURE (plan-769 Phase 1a, 2026-10-21):
 * a target may import a sibling plain-JS core that is itself inside `src/` and self-contained by
 * the same rule (`rv-reference-migration.mjs` -> `rv-node-path-rewrite.mjs`, so the reference
 * baseline script and the viewer run ONE reference walker). Any bare specifier (`node:*`, a
 * package), a `require(`, a non-`.mjs`/`.js` module or an edge leaving `src/` anywhere in the
 * closure is still a problem — that is what would drag a Node- or script-only module along.
 */
describe('scripts → src edges (plan-551 F17)', () => {
  const REPO = resolve(__dirname, '..');
  const SCRIPTS = join(REPO, 'scripts');
  const SPECIFIER = /\b(?:from|import)\s*\(?\s*['"](\.\.?\/[^'"]+)['"]/g;
  const SRC = join(REPO, 'src');
  /** Every specifier of a module (static, re-export, side-effect, dynamic) — relative or not. */
  const ANY_SPECIFIER = /(?:\bfrom\s*|^\s*import\s*|\bimport\s*\(\s*)['"]([^'"]+)['"]/gm;
  const stripComments = (code: string): string =>
    code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

  /**
   * Problems of one src module's import closure: every import must be a relative `.mjs`/`.js`
   * module inside `src/` that is itself clean by this rule; nothing may `require(`.
   */
  function closureProblems(
    file: string, read: (path: string) => string | null, seen = new Set<string>(),
  ): string[] {
    if (seen.has(file)) return [];
    seen.add(file);
    const rel = (p: string): string => p.slice(REPO.length + 1).replace(/\\/g, '/');
    const raw = read(file);
    if (raw === null) return [`${rel(file)}: missing`];
    const code = stripComments(raw);
    const problems: string[] = [];
    if (/\brequire\(/.test(code)) problems.push(`${rel(file)}: uses require()`);
    // Every `import` statement must be read by one of the patterns — a statement whose
    // specifier escaped them is reported rather than silently passed.
    const statements = (code.match(/^\s*import\b(?!\s*\()/gm) ?? []).length;
    const readStatements = (code.match(/^\s*import\s*['"]|^\s*import\b[^;'"]*?\bfrom\s*['"]/gm) ?? []).length;
    if (statements > readStatements) problems.push(`${rel(file)}: an import statement the check cannot read`);
    for (const m of code.matchAll(ANY_SPECIFIER)) {
      const spec = m[1];
      if (!/^\.\.?\//.test(spec)) { problems.push(`${rel(file)}: imports the non-src module '${spec}'`); continue; }
      const dep = resolve(dirname(file), spec);
      if (!dep.startsWith(SRC)) { problems.push(`${rel(file)}: imports '${spec}' outside src/`); continue; }
      if (!/\.m?js$/.test(dep)) { problems.push(`${rel(file)}: imports '${spec}', not a plain .mjs/.js core`); continue; }
      problems.push(...closureProblems(dep, read, seen));
    }
    return problems;
  }
  const readSrc = (path: string): string | null => (existsSync(path) ? readFileSync(path, 'utf8') : null);

  function scriptFiles(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') scriptFiles(path, out); }
      else if (/\.m?js$/.test(entry.name)) out.push(path);
    }
    return out;
  }

  it('every script import into src/ resolves to a self-contained module', () => {
    const edges: string[] = [];
    const problems: string[] = [];
    for (const file of scriptFiles(SCRIPTS)) {
      const code = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      for (const match of code.matchAll(SPECIFIER)) {
        // A specifier inside a template literal is GENERATED code for another tree
        // (`_workspace-lib.mjs` writes the customer workspace's imports), not an import of
        // this script — in a staged tree named `realvirtual-web` it would resolve into src/.
        const lineStart = code.lastIndexOf('\n', match.index) + 1;
        if (code.slice(lineStart, match.index).includes('`')) continue;
        const target = resolve(dirname(file), match[1]);
        if (!target.startsWith(join(REPO, 'src'))) continue;
        const edge = `${file.slice(REPO.length + 1)} -> ${target.slice(REPO.length + 1)}`.replace(/\\/g, '/');
        edges.push(edge);
        if (!existsSync(target)) { problems.push(`${edge}: missing`); continue; }
        for (const p of closureProblems(target, readSrc)) problems.push(`${edge}: ${p}`);
      }
    }
    expect(problems).toEqual([]);
    expect(edges).toContain('scripts/lib/rv-cinematic-frames.mjs -> src/core/engine/rv-cinematic-manifest.mjs');
    expect(edges).toContain('scripts/rv-reference-baseline.mjs -> src/core/engine/rv-reference-migration.mjs');
  });

  it('the closure check still rejects what would drag a Node- or script-only module along', () => {
    const fake = (files: Record<string, string>) => (path: string): string | null =>
      files[path.slice(SRC.length + 1).replace(/\\/g, '/')] ?? null;
    const at = (p: string): string => join(SRC, p);
    // A clean two-level closure passes, a multi-line import included.
    expect(closureProblems(at('a.mjs'), fake({
      'a.mjs': "import {\n  b,\n} from './b.mjs';\nexport const a = b;",
      'b.mjs': 'export const b = 1;',
    }))).toEqual([]);
    // A Node built-in one level down is caught.
    expect(closureProblems(at('a.mjs'), fake({
      'a.mjs': "import { b } from './b.mjs';",
      'b.mjs': "import { readFileSync } from 'node:fs';",
    })).join('\n')).toMatch(/non-src module 'node:fs'/);
    // A package, a require(), a TS module, an edge out of src/, side-effect / re-export / dynamic imports.
    const caught = (code: string): string => closureProblems(at('a.mjs'), fake({ 'a.mjs': code, 't.ts': '' })).join('\n');
    expect(caught("import * as THREE from 'three';")).toMatch(/non-src module 'three'/);
    expect(caught("const fs = require('fs');")).toMatch(/require\(\)/);
    expect(caught("import { t } from './t.ts';")).toMatch(/not a plain \.mjs\/\.js core/);
    expect(caught("import { s } from '../scripts/x.mjs';")).toMatch(/outside src\//);
    expect(caught("import 'node:process';")).toMatch(/non-src module 'node:process'/);
    expect(caught("export * from 'node:path';")).toMatch(/non-src module 'node:path'/);
    expect(caught("const m = await import('node:url');")).toMatch(/non-src module 'node:url'/);
    expect(caught("import x from\n  `./b.mjs`;")).toMatch(/cannot read/);
  });

  it('the record CLI and its frames adapter are not staged into customer workspaces', () => {
    const lib = readFileSync(join(SCRIPTS, '_workspace-lib.mjs'), 'utf8');
    const list = /const CORE_SCRIPT_FILES = \[([\s\S]*?)\];/.exec(lib)?.[1] ?? '';
    expect(list).not.toBe('');
    expect(list).not.toMatch(/rv-record-video|rv-cinematic-frames/);
  });
});

// plan-544 F11: every deploy reports the notices' mode and prints a loud banner in warn mode or
// when the notices are missing — the gate itself lives in the build.
describe('reportThirdPartyNotices (plan-544)', () => {
  let dist: string;
  beforeEach(() => { dist = mkdtempSync(join(tmpdir(), 'rv-notices-report-')); });
  afterEach(() => { rmSync(dist, { recursive: true, force: true }); });
  const capture = () => { const lines: string[] = []; return { lines, log: (m: string) => lines.push(m) }; };

  it('prints a banner in warn mode', () => {
    writeFileSync(join(dist, 'THIRD-PARTY-NOTICES.txt'), 'x');
    writeFileSync(join(dist, 'third-party-notices.json'), JSON.stringify({ mode: 'warn', violations: [{}, {}] }));
    const out = capture();
    const result = reportThirdPartyNotices(dist, out);
    expect(result.mode).toBe('warn');
    expect(out.lines.join('\n')).toMatch(/WARN mode[\s\S]*violations: 2/);
  });

  it('stays quiet in enforce mode', () => {
    writeFileSync(join(dist, 'THIRD-PARTY-NOTICES.txt'), 'x');
    writeFileSync(join(dist, 'third-party-notices.json'), JSON.stringify({ mode: 'enforce', violations: [] }));
    const out = capture();
    expect(reportThirdPartyNotices(dist, out).banner).toBeNull();
    expect(out.lines.join('\n')).toMatch(/enforce mode/);
  });

  it('reports missing notices loudly', () => {
    const out = capture();
    expect(reportThirdPartyNotices(dist, out).banner).toMatch(/MISSING/);
  });
});

describe('bunny-deploy — phase reporting for the watcher deadline (plan-587 F4)', () => {
  let base: string;
  const ENV_KEY = 'RV_DEPLOY_PHASE_FILE';

  beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'rv-deploy-phase-')); });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
  });

  it('Test_DeployPhaseFilePath_EnvWinsOverTheTmpDir', () => {
    // The child runs from a CLONE, which has no workspace root of its own, so the watcher names
    // the path. If this precedence ever flips, the two sides write and read different files and
    // the deadline silently loses its verdict.
    const explicit = join(base, 'watcher-owned.json');
    expect(deployPhaseFilePath({ [ENV_KEY]: explicit })).toBe(explicit);
    expect(deployPhaseFilePath({ [ENV_KEY]: '   ' })).toMatch(new RegExp(`${DEPLOY_PHASE_FILENAME}$`));
    expect(deployPhaseFilePath({})).toMatch(new RegExp(`${DEPLOY_PHASE_FILENAME}$`));
  });

  it('Test_ReportDeployPhase_WritesPhaseAndTimestamp', () => {
    const path = join(base, 'sub', 'deploy-phase.json');
    expect(reportDeployPhase('upload', { path, now: () => 1_700_000_000_000 })).toBe(path);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ phase: 'upload', at: 1_700_000_000_000 });
  });

  it('Test_ReportDeployPhase_IsAtomic_TmpThenRename', () => {
    // A torn read would give the reader `{ phase: 'bu` — it degrades to the conservative
    // no-kill case today, but a half record is a bug waiting for a different reader. So: write
    // to a temp file, THEN rename. Proved by watching the calls, because the race itself is not
    // observable from a single-threaded test.
    const order: string[] = [];
    const path = join(base, 'deploy-phase.json');
    reportDeployPhase('published', {
      path,
      now: () => 1,
      fs: {
        mkdirSync: () => { order.push('mkdir'); return undefined; },
        writeFileSync: (target: string) => { order.push(`write ${String(target).endsWith('.tmp') ? 'tmp' : 'TARGET'}`); },
        renameSync: (from: string, to: string) => { order.push(`rename ${String(from).endsWith('.tmp') ? 'tmp' : '?'} -> ${to === path ? 'target' : '?'}`); },
      },
    });
    expect(order).toEqual(['mkdir', 'write tmp', 'rename tmp -> target']);
  });

  it('Test_ReportDeployPhase_NeverThrows', () => {
    // This is bookkeeping for somebody else's timeout. A deploy must never fail over it.
    expect(reportDeployPhase('build', { path: null as never })).toBeNull();
    expect(reportDeployPhase('build', {
      path: join(base, 'x.json'),
      fs: { mkdirSync: () => { throw new Error('read-only'); }, writeFileSync: () => {}, renameSync: () => {} },
    })).toBeNull();
  });

  it('Test_DeployPublic_ReportsEveryPhaseBoundaryInOrder', async () => {
    // The ORDER is the contract `decideTimeoutKill` leans on: `build` before the first
    // expensive step and the only killable phase; `upload` the moment the remote is about to
    // change; `published` once the purge is through and the build IS live; `smoke` for the
    // checks that follow. Every network call is stubbed — nothing is deployed anywhere.
    const phases: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { method: string }) => (
      init.method === 'GET' ? reply(404) : reply(init.method === 'PUT' ? 201 : 200))));
    const workspaceRoot = mkdtempSync(join(base, 'ws-'));
    const distDir = join(workspaceRoot, 'dist');
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, 'index.html'), '<html><head></head><body></body></html>');
    const cfg = {
      storageZone: 'z', region: 'storage.bunnycdn.com', storageKey: 'K', accountKey: 'A',
      pullZoneId: '42', remotePath: '', googleAnalyticsId: '', newsApiUrl: '',
    };
    await deployPublic(cfg as never, { path: 'dev', demo: true, skipProbe: true } as never, { releaseMarker: null,
      reportPhase: (phase: string) => { phases.push(phase); return null; },
      stageAndBuild: () => ({ workspaceRoot, distDir }),
      sleep: async () => {},
      runSmoke: async () => ({ status: 'ok', failures: [], reportPath: join(base, 'r.json') }),
    } as never);
    expect(phases).toEqual(['build', 'upload', 'published', 'smoke']);
    expect(phases).toEqual([...DEPLOY_PHASES]);
  }, 120_000);

  it('Test_DeployPublic_DryRun_ReportsOnlyTheKillablePhase', async () => {
    // A dry run never touches the remote, so it never leaves `build` — and `build` is exactly
    // the phase in which an outside deadline is allowed to kill.
    const phases: string[] = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await deployPublic({ storageZone: 'z', remotePath: '' } as never, { path: 'dev', demo: true, dryRun: true } as never, { releaseMarker: null,
      reportPhase: (phase: string) => { phases.push(phase); return null; },
      stageAndBuild: () => ({ workspaceRoot: null, distDir: join(base, 'nope') }),
    } as never);
    expect(phases).toEqual(['build']);
  });
});

/**
 * plan-646 Phase 2 (F3b/F3c): `generated/features.json` is produced in the canonical tree from
 * the ORIGINAL manifest before a --demo staging; the staging copies the finished file and never
 * regenerates it, and the Vite emit ships it as `<prefix>/features.json`.
 */
describe('features.json reaches the demo build (plan-646 Phase 2)', () => {
  let work: string;
  let stagedRoot: string | null = null;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 'rvstage-features-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(work, { recursive: true, force: true });
    if (stagedRoot) rmSync(stagedRoot, { recursive: true, force: true });
    stagedRoot = null;
  });

  function stageFixture(withFeatures: boolean, includeGeneratedFiles?: boolean) {
    const core = join(work, 'core');
    const privateRoot = join(work, 'private');
    mkdirSync(privateRoot, { recursive: true });
    const write = (path: string, text: string) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    };
    write(join(core, 'src', 'main.ts'), 'export {};');
    write(join(core, 'tsconfig.json'), JSON.stringify({ compilerOptions: { paths: {} } }));
    write(join(core, 'recipes', 'kinematize-cad-import.md'), '# recipe fixture\n');
    write(join(core, 'public', 'settings.json'), '{}');
    if (withFeatures) write(join(core, 'generated', 'features.json'), '{"version":1}\n');
    const staged = stageFilteredSourceTree({
      coreRoot: core,
      privateRoot,
      profile: { tier: 'core', restrictedFeatures: [] },
      includePublicDemoContent: true,
      ...(includeGeneratedFiles === undefined ? {} : { includeGeneratedFiles }),
    });
    stagedRoot = staged.workspaceRoot;
    return staged;
  }

  it('the core staging list names generated/features.json', () => {
    expect(CORE_GENERATED_FILES).toContain('generated/features.json');
  });

  it('demo staging (includeGeneratedFiles) copies generated/features.json unchanged', () => {
    const staged = stageFixture(true, true);
    expect(readFileSync(join(staged.coreRoot, 'generated', 'features.json'), 'utf8')).toBe('{"version":1}\n');
  });

  it('demo staging without the file stages without error', () => {
    const staged = stageFixture(false, true);
    expect(existsSync(join(staged.coreRoot, 'generated', 'features.json'))).toBe(false);
  });

  it.each([false, undefined])('non-demo staging (includeGeneratedFiles=%s) skips it even when it exists', (flag) => {
    // includePublicDemoContent alone is also true for a plain public deploy, so it is not the gate.
    const staged = stageFixture(true, flag);
    expect(existsSync(join(staged.coreRoot, 'generated', 'features.json'))).toBe(false);
  });

  it.each([
    ['demo', true],
    ['public', false],
  ] as const)('stageAndBuild(%s) asks the staging for generated files: %s', (mode, expected) => {
    const seen: Array<Record<string, unknown>> = [];
    const workspaceRoot = mkdtempSync(join(work, 'rv-customer-workspace-'));
    (stageAndBuild as (o: unknown, d: unknown) => unknown)({ mode, dryRun: true }, {
      stage: (options: Record<string, unknown>) => { seen.push(options); return { workspaceRoot, manifest: {} }; },
      assertTierLeak: () => {},
      build: () => ({ distDir: join(workspaceRoot, 'dist') }),
    });
    expect(seen).toHaveLength(1);
    expect(seen[0].includeGeneratedFiles === true).toBe(expected);
  });

  const cfg = { storageZone: 'z', region: 'storage.bunnycdn.com', storageKey: 'K', accountKey: 'A', pullZoneId: '42', remotePath: '', googleAnalyticsId: '', newsApiUrl: '' };
  //! Staging stand-in that ends the deploy right after staging (dry-run, no dist).
  function recordingStaging(order: string[]) {
    return () => {
      order.push('stageAndBuild');
      return { workspaceRoot: mkdtempSync(join(work, 'rv-customer-workspace-')), distDir: join(work, 'none') };
    };
  }

  it.each(['demo', 'dev'])('--demo --path %s generates features.json before stageAndBuild', async (path) => {
    const order: string[] = [];
    await deployPublic(cfg, { path, demo: true, dryRun: true }, { releaseMarker: null,
      generateFeatures: () => { order.push('generate'); },
      stageAndBuild: recordingStaging(order),
      reportPhase: () => null,
    });
    expect(order).toEqual(['generate', 'stageAndBuild']);
  });

  it('a public (non-demo) deploy does not run the generator', async () => {
    const order: string[] = [];
    await deployPublic(cfg, { path: 'dev', dryRun: true }, { releaseMarker: null,
      generateFeatures: () => { order.push('generate'); },
      stageAndBuild: recordingStaging(order),
      reportPhase: () => null,
    });
    expect(order).toEqual(['stageAndBuild']);
  });

  it('a generator failure aborts the deploy before staging', async () => {
    const order: string[] = [];
    await expect(deployPublic(cfg, { path: 'demo', demo: true, dryRun: true }, { releaseMarker: null,
      generateFeatures: () => generateDemoFeatures({ generate: () => { throw new Error('catalog mismatch'); } }),
      stageAndBuild: recordingStaging(order),
      reportPhase: () => null,
    })).rejects.toThrow(/features\.json generation failed - deploy aborted\.\ncatalog mismatch/);
    expect(order).toEqual([]);
  });

  it('generateDemoFeatures refuses a tree without the private manifest', () => {
    expect(() => generateDemoFeatures({ generate: () => ({ available: false, manifestPath: 'X/tier-manifest.json' }) }))
      .toThrow(/X\/tier-manifest\.json not found/);
  });

  it('generateDemoFeatures writes the generated json to its output', () => {
    const out = join(work, 'generated', 'features.json');
    expect(generateDemoFeatures({ generate: () => ({ available: true, json: '{"version":1}\n' }), out })).toBe(out);
    expect(readFileSync(out, 'utf8')).toBe('{"version":1}\n');
  });

  it('the CLI entry generates before staging (source order guard)', () => {
    const source = readFileSync(resolve(__dirname, '..', 'scripts', 'bunny-deploy.mjs'), 'utf8');
    const body = source.slice(source.indexOf('export async function deployPublic('));
    const generate = body.indexOf("if (mode === 'demo' && generate) timings.time('features', () => generate());");
    const stage = body.indexOf('(deps.stageAndBuild ?? stageAndBuild)(');
    expect(generate).toBeGreaterThan(0);
    expect(generate).toBeLessThan(stage);
  });
});

// ─── /dev build profile and step timing (2026-10-25) ─────────────────────

describe('--dev-fast and [timing] lines', () => {
  let work: string;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'rv-dev-fast-')); });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(work, { recursive: true, force: true }); });

  it('--dev-fast is allowed only for a public / --demo deploy to the prefix dev', () => {
    expect(() => assertDevFastAllowed({ devFast: true, path: 'dev' })).not.toThrow();
    expect(() => assertDevFastAllowed({ devFast: true, path: '/dev/' })).not.toThrow();
    expect(() => assertDevFastAllowed({ devFast: false, path: 'demo' })).not.toThrow();
    for (const opts of [{ path: 'demo' }, { path: 'demo-beta' }, { path: null }, { path: 'dev', root: true }, { path: 'dev', private: true }]) {
      expect(() => assertDevFastAllowed({ devFast: true, ...opts })).toThrow(/--dev-fast is the \/dev build profile only/);
    }
  });

  it('createTimings prints one [timing] line per step, for sync, async and throwing steps', async () => {
    const lines: string[] = [];
    let clock = 0;
    const t = createTimings((line: string) => lines.push(line), () => clock);
    t.mark('stage', 1234);
    expect(t.time('features', () => { clock += 500; return 7; })).toBe(7);
    await t.time('upload', async () => { clock += 2000; });
    expect(() => t.time('broken', () => { clock += 100; throw new Error('x'); })).toThrow('x');
    expect(lines).toEqual(['[timing] stage 1.2s', '[timing] features 0.5s', '[timing] upload 2.0s', '[timing] broken 0.1s']);
  });

  it('stageAndBuild hands devFast and the timing callback to the build only when asked', () => {
    const builds: Array<Record<string, unknown>> = [];
    const deps = {
      stage: () => { const workspaceRoot = mkdtempSync(join(work, 'ws-')); return { workspaceRoot, manifest: {} }; },
      assertTierLeak: () => {},
      build: (_root: string, options: Record<string, unknown>) => { builds.push(options); return { distDir: join(work, 'dist') }; },
      assertProvenance: () => {},
    };
    const marks: string[] = [];
    const timings = { mark: (step: string) => marks.push(step), time: (_s: string, fn: () => unknown) => fn() };
    (stageAndBuild as (o: unknown, d: unknown) => unknown)({ mode: 'demo', dryRun: true }, deps);
    (stageAndBuild as (o: unknown, d: unknown) => unknown)({ mode: 'demo', dryRun: true, devFast: true, timings }, deps);
    expect('devFast' in builds[0]).toBe(false);
    expect('onTiming' in builds[0]).toBe(false);
    expect(builds[1].devFast).toBe(true);
    (builds[1].onTiming as (s: string, ms: number) => void)('vite-build', 10);
    expect(marks).toEqual(['stage', 'vite-build']);
  });

  it('deployPublic passes devFast to the staging for --path dev and refuses it for /demo', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const staging = (options: Record<string, unknown>) => { seen.push(options); return { workspaceRoot: null, distDir: join(work, 'none') }; };
    const cfg = { storageZone: 'z', remotePath: '' };
    await deployPublic(cfg, { path: 'dev', demo: true, dryRun: true, devFast: true }, { releaseMarker: null, stageAndBuild: staging, generateFeatures: () => {}, reportPhase: () => {} });
    expect(seen[0].devFast).toBe(true);
    await deployPublic(cfg, { path: 'dev', demo: true, dryRun: true }, { releaseMarker: null, stageAndBuild: staging, generateFeatures: () => {}, reportPhase: () => {} });
    expect('devFast' in seen[1]).toBe(false);
    await expect(deployPublic(cfg, { path: 'demo', demo: true, dryRun: true, devFast: true }, { releaseMarker: null, stageAndBuild: staging, generateFeatures: () => {}, reportPhase: () => {} }))
      .rejects.toThrow(/--dev-fast/);
    expect(seen).toHaveLength(2);
  });

  it('runBuild sets RV_DEV_FAST_BUILD=1 only with devFast and never inherits it; it reports step timings', () => {
    const workspaceRoot = join(work, 'workspace');
    mkdirSync(workspaceRoot, { recursive: true });
    writeFileSync(join(workspaceRoot, 'package.json'), '{"name":"staged-fixture","version":"1.0.0"}');
    writeFileSync(join(workspaceRoot, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
    const envs: Array<Record<string, string | undefined>> = [];
    const npmRunner = (args: string[], options: { cwd: string; env?: Record<string, string | undefined> }) => {
      if (args.join(' ') === 'run build') {
        envs.push({ ...(options.env ?? {}) });
        mkdirSync(join(options.cwd, 'dist'), { recursive: true });
        writeFileSync(join(options.cwd, 'dist', 'app.js'), 'built');
      }
    };
    vi.stubEnv('RV_DEV_FAST_BUILD', '1');
    const steps: string[] = [];
    runBuild(workspaceRoot, { npmRunner, mode: 'demo', sourceRoot: work, onTiming: (step: string) => steps.push(step) });
    runBuild(workspaceRoot, { npmRunner, mode: 'demo', sourceRoot: work, devFast: true });
    expect(envs[0].RV_DEV_FAST_BUILD).toBeUndefined();
    expect(envs[1].RV_DEV_FAST_BUILD).toBe('1');
    expect(steps).toEqual(['deps', 'vite-build', 'provenance']);
  });
});

describe('buildLinkWithPassword (--link-with-password)', () => {
  it('appends the URL-encoded password after the fragment', async () => {
    const { buildLinkWithPassword } = await import('../scripts/bunny-deploy.mjs');
    expect(buildLinkWithPassword('https://web.realvirtual.io/abc/', 'FRAG', 'p w&ä')).toBe(
      'https://web.realvirtual.io/abc/#k=FRAG&pw=p%20w%26%C3%A4',
    );
  });
});


describe('injectShareIntoSettings', () => {
  let work: string;
  beforeEach(() => { work = mkdtempSync(join(tmpdir(), 'rv-share-settings-')); });
  afterEach(() => { rmSync(work, { recursive: true, force: true }); });

  it('merges only the supplied sharing keys and preserves other settings', () => {
    const path = join(work, 'settings.json');
    writeFileSync(path, JSON.stringify({ connectChannel: 'stable', share: { allowed: false, default: false } }));
    expect(injectShareIntoSettings(path, { default: true })).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ connectChannel: 'stable', share: { allowed: false, default: true } });
    expect(injectShareIntoSettings(path, { allowed: true })).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8')).share).toEqual({ allowed: true, default: true });
  });

  it('adds sharing to existing settings but neither writes on dry-run nor creates missing files', () => {
    const path = join(work, 'settings.json');
    const original = '{ "connectChannel": "stable" }\n';
    writeFileSync(path, original);
    expect(injectShareIntoSettings(path, { default: true }, true)).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(injectShareIntoSettings(path, { default: true })).toBe(true);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ connectChannel: 'stable', share: { default: true } });
    expect(injectShareIntoSettings(join(work, 'missing.json'), { default: true })).toBe(false);
  });
});

it('injects deferred terms only into the public demo artifact and respects dry-run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rv-terms-'));
  const file = join(dir, 'settings.json');
  try {
    writeFileSync(file, JSON.stringify({ sourceUrl: 'keep' }));
    expect(injectTermsOnFirstActionIntoSettings(file, false)).toBe(false);
    expect(injectTermsOnFirstActionIntoSettings(file, true, true)).toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ sourceUrl: 'keep' });
    expect(injectTermsOnFirstActionIntoSettings(file, true)).toBe(true);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ sourceUrl: 'keep', termsOnFirstAction: true });
    expect(injectTermsOnFirstActionIntoSettings(join(dir, 'missing'), true)).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
