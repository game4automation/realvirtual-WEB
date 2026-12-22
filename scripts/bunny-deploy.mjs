// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * bunny-deploy.mjs — Unity-independent, CI-capable Bunny CDN deploy CLI for the
 * realvirtual WebViewer. Builds the Vite app, then diff-uploads dist/ (+ project
 * GLBs) to Bunny CDN Edge Storage — public demo or a private customer project.
 *
 * Behavior is a 1:1 parity port of the Unity C# tooling (BunnyCdnUploader.cs +
 * WebViewerToolbar.cs); the reusable logic lives in `_bunny-lib.mjs`. The GLB
 * export itself stays Unity-bound — this tool deploys existing builds + models.
 *
 * Credentials come exclusively from env (no EditorPrefs, no hardcoded secret).
 * See `.env.example`.
 *
 * Exit code (plan-503): 0 = deploy OK and demo smoke OK (or skipped), 1 = deploy error,
 * 3 = deploy OK — the build IS live — but the demo smoke FAILED (SmokeFailedError). A public
 * deploy runs `scripts/rv-demo-smoke.mjs` against the live target after the purge, inside the
 * publish lock; `--no-smoke` skips it, `--dry-run` and `--private` never run it.
 *
 * Three forms, two axes — WHICH CODE is compiled in, and WHICH CONTENT ships with it:
 *
 *   form        code tier                      content                     target
 *   ----------  -----------------------------  --------------------------  -------------
 *   (default)   core only (AGPL, stubs)        public demo (scenes, lib)   {path}/
 *   --demo      commercial (all features)      public demo (scenes, lib)   {path}/
 *   --private   commercial + customer project  customer project only       {code}/
 *
 * `--demo` is the hosted demo of the full commercial product (ADR-047): the private
 * TypeScript is compiled in and never published — chunks yes, sources and `.map` no. It is
 * the public form in every other respect: same remote prefix, same model allowlist, same
 * scene pruning, same SEO/GA/news injection, same GLB signing.
 *
 * Usage:
 *   node scripts/bunny-deploy.mjs --path demo              # public, custom remote prefix
 *   node scripts/bunny-deploy.mjs --root                   # public deploy at the ZONE ROOT (explicit)
 *   node scripts/bunny-deploy.mjs --demo --path demo --base /demo/   # commercial demo
 *   node scripts/bunny-deploy.mjs --private --project "Kunde XY"
 *   node scripts/bunny-deploy.mjs --private --project "Kunde XY" --link-with-password # also print a secret link carrying the password
 *   node scripts/bunny-deploy.mjs --private --project "Kunde XY" --print-link # full secret link on stdout only
 *   node scripts/bunny-deploy.mjs --private --project "Kunde XY" --rotate-fragment # explicitly replace the link secret
 *   node scripts/bunny-deploy.mjs --private --list         # list private projects
 *   node scripts/bunny-deploy.mjs --force                  # skip diff, upload all
 *   node scripts/bunny-deploy.mjs --demo --draco           # one run override (--no-draco keeps raw)
 *   node scripts/bunny-deploy.mjs --dry-run                # log only, no build/upload
 *   node scripts/bunny-deploy.mjs --path dev --skip-probe  # skip the post-deploy probe (plan-508)
 *   node scripts/bunny-deploy.mjs --private --project X --core-root <trio>/realvirtual-WebViewer~ \
 *     --private-root <trio>/realvirtual-WebViewer-Private~   # plan-2588: these sources, this tool
 *   node scripts/bunny-deploy.mjs --demo --path dev --no-smoke   # skip the post-deploy demo smoke
 *   node scripts/bunny-deploy.mjs --demo --path dev --dev-fast   # lighter /dev build profile (watcher)
 *
 * Every run prints `[timing] <step> <seconds>s` lines (features, stage, deps, private-deps,
 * vite-build, provenance, postprocess, lock-wait, upload, purge, probe, smoke, total); the /dev
 * watcher copies them into one `TIMING` line of its watch.log.
 */

import { normalizeAudience } from './lib/rv-audience.mjs';
import { readFileSync, writeFileSync, existsSync, renameSync, rmSync, readdirSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
// One source-artifact policy for hosted builds and delivered static builds.
import { assertNoPublishableSource } from './_rv-publishable-source.mjs';
export { assertNoPublishableSource };

import {
  loadConfig,
  BunnyClient,
  collectLocalFiles,
  buildRemoteIndex,
  selectFilesToUpload,
  stageHostedProject,
  hostedForcedUploadRels,
  discoverPrivateProjects,
  loadProject,
  sanitizeDemoName,
  applyPublicModelAllowlist,
  publicDemoModelAllowlist,
  publicDemoManifestMisses,
  publicDemoDir,
  isAlwaysUploadFile,
  assertNoDevArtifacts,
  PUBLIC_MODEL_PREFIX,
  applyPublicScenePruning,
  PUBLIC_TEST_SCENE_PREFIX,
  injectSeoTags,
  injectNoindex,
  writeSeoArtifacts,
  PUBLIC_BASE_URL,
  SEO_CANONICAL_PATH,
  injectNewsIntoSettings,
  injectShareIntoSettings,
  injectTermsOnFirstActionIntoSettings,
  stampCatalogHashes,
  probePublishedAssets,
  PROBE_MISSING_ASSET,
  setDeliveryLookup,
  isCatalogFile,
  expectedHostedSnapshot,
  reconcileRemoteSnapshot,
} from './_bunny-lib.mjs';
import {
  planDemoProjects, stageDemoProjects, demoProjectsReportLines, assertDemoProjectsComplete,
  DEMO_MANAGED_TOP_LEVEL, DEMO_PROJECTS_LIST_FILE, demoUploadRank,
} from './_demo-projects.mjs';
import { assertDemoAppLibrary, deliveredAppLibraryManifest } from './lib/rv-app-library-curation.mjs';
import { manifestHashDiff, verifyPublishedDocuments, reportHashPreview } from './lib/deploy-document-integrity.mjs';
import { retryPublishProbe } from './lib/deploy-probe-http.mjs';
import { withDerivedDocuments } from './_rv-manifest.mjs';
// plan-604: these three moved INTO the lib so the delivered partner CLI can reach them
// without importing this file (which carries the register and the demo/smoke machinery).
// Re-exported here because they were part of this module's surface and the test suite,
// the /dev watcher and the Unity-parity comments all name them at this address.
export { isCatalogFile, expectedHostedSnapshot, reconcileRemoteSnapshot };
import { generateFragmentSecret, bytesToBase64Url, base64UrlToBytes } from './lib/rv-crypto.mjs';
import { loadSigningConfig, signGlbFile } from './rv-sign-glb.mjs';
import { assertPublishTarget } from './_rv-guards.mjs';
import { assertProjectDistributable, parseLibrarySourceArgs } from './lib/rv-library-trim.mjs';
import {
  assertBuildProvenance,
  assertNoCrossTierLeak,
  hasDeliveryConfig,
  keepStagingRequested,
  loadDeliveryConfig,
  resolveSourceRoots,
  runBuild as runFilteredBuild,
  stageFilteredSourceTree,
  withStagingCleanup,
} from './_workspace-lib.mjs';
import { assertValidProject } from './validate-project.mjs';
import { resolveCustomerForProject, resolveHostedEncryption, recordHostedFragment, rotateHostedFragment } from './_rv-customers.mjs';
import { documentCompressionProvenance, recordPublishProvenance } from './_rv-provenance.mjs';
import { compressStagedGlbs, parseDracoArguments, reportPublishDraco, stampProjectDocumentRows } from './lib/rv-publish-draco.mjs';
import { NOTICES_JSON, NOTICES_TXT, noticesWarnBanner, readNoticesMode } from './lib/rv-third-party-notices.mjs';
import { loadDeployEnv, resolveDeployEnvFile } from './lib/deploy-env.mjs';
export { resolveDeployEnvFile };
import { findReleaseMarker, tmpDir } from './lib/rv-machine-paths.mjs';
import { acquirePublishLock } from './rv-publish-lock.mjs';
import { distFingerprint, runDemoSmoke } from './rv-demo-smoke.mjs';
import { DEFAULT_OUTPUT as FEATURES_JSON_FILE, generateFeatures } from './gen-features-json.mjs';
import { explicitProjectsDirProblems, sameDirectory, sourceStagingOptions } from './lib/rv-source-roots.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
//! The SOURCE trees a deploy stages (plan-2588 Phase 1). `ROOT` stays the tool (smoke runner,
//! dist default); without `--core-root/--private-root/--connect-root` the sources are `ROOT` and its
//! siblings, exactly as before. main() replaces them from argv before anything is read.
let sourceRoots = resolveSourceRoots([], ROOT);
//! The core tree whose version, release marker and staged sources this deploy publishes.
function sourceCoreRoot() { return sourceRoots.coreRoot; }
const HOSTED_REGISTER_ERROR = 'Customer register read, validation or project ownership failed; hosted deploy aborted before upload. Check the register locally.';

/** Build an opt-in secret link; only the password needs URI encoding. */
export function buildLinkWithPassword(baseUrl, fragmentB64, password) {
  return `${baseUrl}#k=${fragmentB64}&pw=${encodeURIComponent(password)}`;
}

//! Read the last published mode, never guess when the remote state is unreadable.
export async function detectPublishedMode(baseUrl, fetchImpl = fetch) {
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/settings.json`, {
      method: 'GET', cache: 'no-store',
    });
    if (response.status === 404) return 'none';
    if (!response.ok) return 'unknown';
    const settings = await response.json();
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return 'unknown';
    const enc = settings.encryption;
    if (!enc || enc.enabled === false) return 'none';
    if (enc.enabled !== true) return 'unknown';
    if (enc.mode === 'link-key') return 'link-key';
    if (enc.mode === undefined && typeof enc.probe === 'string' && enc.probe) return 'password';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

//! CLI preflight: all register/configuration/mode errors precede build and upload.
//! Do not echo a register exception: JSON parser diagnostics can quote secrets.
export async function prepareHostedDeployment({
  privateRoot, projectKey, baseUrl, env = process.env, dryRun = false,
  rotateFragment = false, fetchImpl = fetch, resolveOwner = resolveCustomerForProject,
}) {
  let customer;
  try {
    customer = resolveOwner(privateRoot, projectKey);
  } catch {
    throw new Error(HOSTED_REGISTER_ERROR);
  }
  const hosted = resolveHostedEncryption(customer, env);
  if (hosted.problems.length) throw new Error(hosted.problems.join('\n'));
  const previous = dryRun ? 'none' : await detectPublishedMode(baseUrl, fetchImpl);
  if (previous === 'unknown') {
    throw new Error('Cannot determine the published encryption mode: settings.json could not be fetched or parsed, or its encryption configuration is unrecognized. Deploy aborted before upload.');
  }
  const switching = (previous === 'password' || previous === 'link-key')
    && hosted.mode !== null && previous !== hosted.mode;
  if (switching && !rotateFragment) {
    throw new Error('Changing between password and link-key requires --rotate-fragment: the old link would still open it using the same fragment.');
  }
  if (rotateFragment && hosted.mode && typeof env?.RV_DEPLOY_FRAGMENT === 'string' && env.RV_DEPLOY_FRAGMENT.trim()) {
    throw new Error('Unset RV_DEPLOY_FRAGMENT before using --rotate-fragment so the new fragment can be kept in the register.');
  }
  let fragmentB64 = null;
  let encryption = null;
  if (hosted.mode) {
    const fresh = rotateFragment || !hosted.fragment;
    fragmentB64 = fresh ? bytesToBase64Url(generateFragmentSecret()) : hosted.fragment;
    encryption = {
      ...(hosted.mode === 'link-key' ? { mode: 'link-key' } : { password: hosted.password }),
      fragmentSecret: base64UrlToBytes(fragmentB64),
    };
    if (fresh && customer && !dryRun) {
      try {
        if (rotateFragment) rotateHostedFragment(privateRoot, customer.customer, fragmentB64);
        else recordHostedFragment(privateRoot, customer.customer, fragmentB64);
      } catch {
        throw new Error('Could not persist the hosted fragment in the register; deploy aborted before upload. Check register access locally.');
      }
    }
  }
  const fragmentInRegister = Boolean(customer && !dryRun && hosted.mode
    && (rotateFragment || !hosted.fragment || fragmentB64 === customer.hosted?.fragment));
  return { customer, hosted, encryption, fragmentB64, fragmentInRegister };
}

//! Secret links bypass every logger. Dry-runs never disclose link material.
export function printHostedLink({ baseUrl, hosted, fragmentB64, customer,
  fragmentInRegister = Boolean(customer && hosted.fragment === fragmentB64), dryRun = false,
  printLink = false, linkWithPassword = false }, output = {}) {
  const writeInfo = output.info ?? info;
  const writeLog = output.log ?? log;
  const stdout = output.stdout ?? process.stdout;
  writeInfo('url', baseUrl);
  if (!hosted.mode) return;
  writeLog(fragmentInRegister && !dryRun
    ? 'Encrypted deploy: fragment kept in the register; use --print-link to show the link.'
    : 'Encrypted deploy: use --print-link to show the link; keep environment link material securely.');
  if (dryRun) return;
  if (printLink) stdout.write(`${baseUrl}#k=${fragmentB64}\n`);
  if (linkWithPassword && hosted.mode === 'password') {
    writeLog('Warning: this link carries the password and must be treated as a secret.');
    stdout.write(`${buildLinkWithPassword(baseUrl, fragmentB64, hosted.password)}\n`);
  }
}

// plan-604: `_bunny-lib` no longer imports the delivery machinery itself (that edge would
// put the customer register into every partner's workspace). THIS is the caller that has
// it, so this is where the lookup is registered — before any loadProject() call.
setDeliveryLookup((privateRoot, folderName) => {
  try {
    return hasDeliveryConfig(privateRoot, folderName) ? loadDeliveryConfig(privateRoot, folderName) : null;
  } catch {
    throw new Error(HOSTED_REGISTER_ERROR);
  }
});

//! Load credentials from a gitignored .env file into process.env (dependency-free).
//! CI / real shell env wins — we only fill keys that aren't already set. Vite
//! auto-loads .env.production for the BUILD, but this plain Node script does not,
//! so without this `npm run deploy` can't see BUNNY_* locally. Mirrors .env.example.
//!
//! The parsing lives in `lib/rv-dotenv.mjs` since plan-587 F7, and the policy
//! `firstNonEmpty` IS the "real shell env wins" rule this comment promises —
//! now named instead of hidden in an `if`. `dev-deploy-watch.mjs` shares the
//! parser but folds with `last`; that difference was MEASURED (§4b M2) and is
//! kept on purpose, because unifying it would have inverted the precedence here.
function loadDotEnv() {
  loadDeployEnv({ root: sourceCoreRoot(), env: process.env });
}

//! Read optional release metadata. Missing state/lock is refused by the preflight.
function readReleaseJson(path) {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new Error(`Cannot read release metadata ${path}`);
  }
}

//! Path containment uses path segments, so a similarly named checkout cannot pass.
function insideDirectory(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

//! Snapshot the trio's plain JSON metadata for a side-effect-free preflight.
//! No marker means the standalone public-core deploy keeps its existing behavior.
export function releaseContext(deps = {}) {
  const { root = ROOT, env = process.env } = deps;
  const release = Object.hasOwn(deps, 'releaseMarker') ? deps.releaseMarker : findReleaseMarker(root);
  if (!release) return null;
  const trioRoot = dirname(release.path);
  const { marker } = release;
  const privateRoot = marker?.repos?.private?.path;
  if (typeof privateRoot !== 'string' || !isAbsolute(privateRoot)) {
    throw new Error(`Release marker ${release.path} must name an absolute private repo path`);
  }
  return {
    trioRoot, marker, privateRoot, projectsDir: join(privateRoot, 'projects'),
    state: readReleaseJson(join(trioRoot, '.rv-release.state.json')),
    lock: readReleaseJson(join(trioRoot, '.rv-release.lock')),
    envFile: resolveDeployEnvFile({ root, env }),
  };
}

//! Pure release preflight; release-cut owns the operation lock for the whole deploy.
export function releaseDeployProblems({ ctx, env = process.env, projectsDir = null }) {
  if (!ctx) return [];
  const problems = [];
  if (ctx.state?.phase !== 'deploying') {
    problems.push('run release-cut begin-deploy first: every delivery must be finished');
  }
  if (!env.RV_RELEASE_LOCK_NONCE || !ctx.lock?.nonce
      || env.RV_RELEASE_LOCK_NONCE !== ctx.lock.nonce) {
    problems.push('run the deploy through release-cut deploy <version> -- ... (release operation lock required)');
  }
  for (const dir of new Set([projectsDir, env.BUNNY_PRIVATE_PROJECTS_DIR].filter(Boolean))) {
    if (!insideDirectory(ctx.privateRoot, dir)) {
      problems.push(`Projects directory ${dir} is outside the release trio private repo; canonical-checkout overrides are refused`);
    }
  }
  if (!env.RV_WEB_DEPLOY_ENV && ctx.envFile?.source !== '.env.production') {
    problems.push('RV_WEB_DEPLOY_ENV is required for a release deploy unless the core worktree has .env.production');
  }
  return problems;
}

// ─── Phase reporting for the watcher's timeout (plan-587 F4) ─────────────

//! Name of the file this deploy reports its phase in.
export const DEPLOY_PHASE_FILENAME = 'deploy-phase.json';

//! The phases, in the order they happen. `build` is the only one in which the deploy may be
//! killed from the outside — see `KILLABLE_PHASES` in `lib/rv-proc.mjs`.
export const DEPLOY_PHASES = Object.freeze(['build', 'upload', 'published', 'smoke']);

//! Where to report the phase: `RV_DEPLOY_PHASE_FILE` when the parent named a path (the deploy
//! watcher does, and it MUST, because a watcher clone and this script would otherwise each
//! compute their own `tmpDir()`), else `<RV_DELIVER_TMP>/deploy-phase.json`.
//!
//! Returns `null` when neither is available — a clone without a `.plastic` ancestor and without
//! `RV_WORKSPACE_ROOT` has no tmp dir, and reporting is then simply off. Never throws: this is
//! bookkeeping for somebody else's timeout, never a reason to fail a deploy.
export function deployPhaseFilePath(env = process.env) {
  const explicit = String(env.RV_DEPLOY_PHASE_FILE ?? '').trim();
  if (explicit) return explicit;
  try { return join(tmpDir(), DEPLOY_PHASE_FILENAME); } catch { return null; }
}

//! Reports one phase change ATOMICALLY: write to a pid-suffixed temp file, then `rename` over
//! the target. The reader (`decideTimeoutKill` in `lib/rv-proc.mjs`) must never see half a
//! record — on a torn read it would fall back to "unreadable", which is the conservative
//! no-kill case, but a `{ phase: 'bu` is a bug waiting for a different reader.
//!
//! Returns the path written, or `null` when reporting is off or the write failed. Never throws.
export function reportDeployPhase(phase, { path = deployPhaseFilePath(), now = Date.now, fs = { mkdirSync, writeFileSync, renameSync } } = {}) {
  if (!path) return null;
  try {
    fs.mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ phase, at: now() })}\n`);
    fs.renameSync(tmp, path);
    return path;
  } catch {
    return null; // The deploy does not depend on being observable.
  }
}

// ─── CLI args (parity with webtest.mjs getArg/hasFlag) ───────────────────

const args = process.argv.slice(2);
function getArg(name, defaultVal) {
  const idx = args.indexOf(`--${name}`);
  if (idx === -1) return defaultVal;
  if (idx + 1 < args.length && !args[idx + 1].startsWith('--')) return args[idx + 1];
  return defaultVal;
}
function hasFlag(name) {
  return args.includes(`--${name}`);
}

// ─── ANSI colors ─────────────────────────────────────────────────────────
const RESET = '\x1b[0m';
const DIM = '\x1b[2m';
const RED = '\x1b[31m';
const GREEN = '\x1b[32m';
const CYAN = '\x1b[36m';
const MAGENTA = '\x1b[35m';
const YELLOW = '\x1b[33m';

function log(msg) { console.log(msg); }

//! One `[timing] <step> <seconds>s` line per measured step (the /dev watcher parses exactly this
//! shape out of last-deploy.log). Returns `{ mark(step, ms), time(step, fn) }`; `time` measures a
//! sync or async `fn` and reports even when it throws. Never throws itself.
export function createTimings(write = log, now = Date.now) {
  const mark = (step, ms) => {
    try { write(`[timing] ${step} ${(Math.max(0, ms) / 1000).toFixed(1)}s`); } catch { /* diagnostics only */ }
  };
  const time = (step, fn) => {
    const started = now();
    let result;
    try {
      result = fn();
    } catch (error) {
      mark(step, now() - started);
      throw error;
    }
    if (result && typeof result.then === 'function') {
      return result.finally(() => mark(step, now() - started));
    }
    mark(step, now() - started);
    return result;
  };
  return { mark, time };
}

//! `--dev-fast` (the /dev watcher): the lighter build profile — `RV_DEV_FAST_BUILD=1` for Vite,
//! see vite.config.ts. Allowed only for a public / `--demo` deploy to the remote prefix `dev`:
//! `/demo`, `/demo-beta`, a `--root` deploy and every `--private` deploy keep the release build.
export function assertDevFastAllowed({ devFast = false, private: isPrivate = false, root = false, path = null } = {}) {
  if (!devFast) return;
  if (isPrivate || root || normalizeRemotePrefix(path) !== 'dev') {
    throw new Error('--dev-fast is the /dev build profile only: it needs a public or --demo deploy with --path dev '
      + '(never --private, --root or any other target).');
  }
}
function info(label, value) { console.log(`  ${CYAN}${label.padEnd(10)}${RESET}: ${value}`); }

function humanSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Reject a `--base` that was mangled by MSYS path conversion BEFORE anything is
 * built or uploaded. Git Bash rewrites a standalone `/demo/` argument into
 * `C:/Program Files/Git/demo/`; the build then bakes that Windows path into
 * index.html, build and upload report success, and the live site 404s on every
 * asset. A valid base is relative (`./`) or a simple absolute URL path like
 * `/demo/` — never something with a drive letter, backslash or spaces.
 */
function assertSaneBase(base) {
  if (base == null) return;
  if (/^\.?\/(?:[\w.-]+(?:\/[\w.-]+)*\/?)?$/.test(base)) return;
  throw new Error(
    `--base "${base}" is not a valid URL base path. `
    + 'This is the MSYS/Git-Bash path mangling: a leading "/" argument was rewritten into a '
    + 'Windows path. Run the deploy from PowerShell, or prefix the Bash command with '
    + 'MSYS_NO_PATHCONV=1.',
  );
}

// ─── Build ───────────────────────────────────────────────────────────────

//! The staging profile of the `--demo` form: the FULL commercial tier and nothing beyond it.
//! `restrictedFeatures` is the load-bearing half — agents and omniverse are restricted, so
//! leaving them out of the entitlement list is what keeps them (and the whole internal tier)
//! out of a publicly hosted build. It is the profile a commercial customer without extras
//! receives, which is the point: the demo shows what a customer gets. The one entitlement is
//! `demo-welcome` (plan-646 F14), the public-demo welcome window: restricted so that no
//! customer delivery can carry it, and inert in every `--demo` build except the one for the
//! target path `demo` — the build flag decides that (demoWelcomeForTarget), not the profile.
export const DEMO_PROFILE = Object.freeze({ tier: 'commercial', restrictedFeatures: Object.freeze(['demo-welcome']) });

//! Public remote prefixes whose deploys reuse the shared node_modules build cache (plan-487).
//! Only the internal channels: `/dev` is "latest work in progress" and `/demo-beta` its
//! rehearsal target. `/demo`, a `--root` deploy and every private/customer deploy keep the
//! fresh `npm ci` — reproducibility before speed where the artifact is public or delivered.
const FAST_BUILD_PREFIXES = new Set(['dev', 'demo-beta']);

//! The effective remote prefix of a public deploy as one comparable token: `demo`, `/demo/`,
//! `demo/` and `\demo` all read `demo`; a nested prefix keeps its inner slashes.
export function normalizeRemotePrefix(remotePrefix) {
  return String(remotePrefix ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
}

//! Decides whether a PUBLIC deploy to `remotePrefix` builds with the dependency cache.
export function fastBuildForPublicTarget(remotePrefix, { root = false } = {}) {
  if (root) return false;
  return FAST_BUILD_PREFIXES.has(normalizeRemotePrefix(remotePrefix));
}

//! plan-646 F14: whether this deploy builds the public-demo welcome window
//! (`__RV_DEMO_WELCOME__`). True only for the `--demo` form AND the effective target path
//! `demo` — `/dev` (the watcher), `/demo-beta`, a `--root` deploy, a plain public deploy and
//! every private deploy build it as `false`. The answer is handed to the build explicitly;
//! an `RV_DEMO_WELCOME` in the operator's environment never decides it.
export function demoWelcomeForTarget({ demo = false, remotePrefix = null, root = false } = {}) {
  if (!demo || root) return false;
  return normalizeRemotePrefix(remotePrefix) === 'demo';
}

//! The register entry of a project whose customer is reached by a hosted link only
//! (`delivery.channel: "hosted-link"`), or `null`. Such a customer has no git delivery, so
//! `loadDeliveryConfig` refuses it; the hosted deploy still needs its tier and its project.
function hostedLinkOwner(privateRoot, projectKey, resolveOwner) {
  const owner = resolveOwner(privateRoot, projectKey);
  return owner?.delivery?.channel === 'hosted-link' ? owner : null;
}

//! Stages the filtered source tree and builds it. The staging directory is created here, so it
//! is also removed here whenever the tier check, the build or the provenance check throws —
//! the caller has no handle yet at that point (plan-487 F1). Once this returns, the caller OWNS
//! `workspaceRoot` and must remove it itself (see releaseStaging). `deps` is a test seam.
//! plan-2588 review finding 2: `sourceRoots` (default: this run's, from argv) names the trees to
//! stage; with explicit roots a `--demo` staging takes `generatedFiles` ({ 'generated/features.json':
//! text }, generated by deployPublic from the SOURCE catalog + manifest) and writes them into the
//! staged core — never into the canonical checkout, never a stale copy from the source tree.
export function stageAndBuild({ mode, audience = mode === 'demo' ? 'demo' : 'customer', projectDir = null, base = null, dryRun = false, fast = false, demoWelcome = false, devFast = false, timings = null, onlinePublish = false, librarySources = null, sourceRoots: roots = sourceRoots, generatedFiles = null, demoPlan = null }, deps = {}) {
  const {
    stage = stageFilteredSourceTree,
    assertTierLeak = assertNoCrossTierLeak,
    build: buildStep = runFilteredBuild,
    assertProvenance = assertBuildProvenance,
    resolveOwner = resolveCustomerForProject,
  } = deps;
  audience = mode === 'private' ? 'customer' : normalizeAudience(audience);
  info('audience', audience);
  const demo = mode === 'demo';
  const privateRoot = projectDir ? dirname(dirname(projectDir)) : roots.privateRoot;
  // plan-2588 review round 2, finding 1: the register and manifest come from the project's tree, so
  // with explicit roots that tree has to BE the named private tree — refused before anything is staged.
  // Round 3, finding 1: compared natively, so a project path from the marker (native) and a root named
  // through a SUBST drive or junction are the same tree.
  if (roots.explicit && projectDir && !sameDirectory(roots.privateRoot, privateRoot)) {
    throw new Error(`Project ${projectDir} is not in --private-root ${roots.privateRoot}; explicit source roots never mix trees.`);
  }
  const projectKey = projectDir ? projectDir.split(/[\\/]/).filter(Boolean).pop() : null;
  // A hosted-link customer stages from its register entry: its tier and entitlements, its
  // project — and, like the demo, no customer workspace files (there is no repository to
  // write them into, and no git delivery config to write them from).
  const hostedOwner = projectKey && !demo ? hostedLinkOwner(privateRoot, projectKey, resolveOwner) : null;
  const delivery = hostedOwner
    ? {
      customer: hostedOwner.customer,
      extensions: hostedOwner.extensions ?? { enabled: false },
      kind: hostedOwner.kind,
      channel: 'hosted-link',
      projects: [...hostedOwner.delivery.projects],
      projectKey,
      tier: hostedOwner.delivery.tier,
      restrictedFeatures: [...hostedOwner.delivery.restrictedFeatures],
    }
    : (projectKey ? loadDeliveryConfig(privateRoot, projectKey) : null);
  const profile = demo ? DEMO_PROFILE : (delivery ?? { tier: 'core', restrictedFeatures: [] });
  const stageStarted = Date.now();
  const staged = stage({
    audience,
    coreRoot: roots.explicit ? roots.coreRoot : ROOT,
    privateRoot,
    // plan-2588: the CONNECT checkout and the feature catalog follow the named sources ({} without).
    ...sourceStagingOptions(roots),
    projectKey,
    delivery,
    profile,
    hostedExtensions: !demo && Boolean(projectKey),
    onlinePublish: mode === 'private' && onlinePublish,
    // The two things that make this the DEMO staging rather than a customer delivery:
    // the public demo content stays (a commercial tier would otherwise drop it), and no
    // customer workspace is generated (there is no customer, and no delivery config to
    // generate one from).
    // plan-646: generated/features.json was regenerated by deployPublic just before this. With
    // explicit source roots (plan-2588) it is not copied from the source tree but written below.
    ...(demo ? { includePublicDemoContent: true, includeGeneratedFiles: !roots.explicit, workspaceFiles: false,
      trustedLibraryCodeKeys: demoPlan?.trustedLibraryCodeKeys ?? [] } : {}),
    ...(hostedOwner ? { workspaceFiles: false } : {}),
    // plan-778 F15: where the project's library projects are found for the trim.
    ...(librarySources ? { librarySources } : {}),
  });
  timings?.mark('stage', Date.now() - stageStarted);
  return withStagingCleanup(staged.workspaceRoot, () => {
    if (demo && roots.explicit) writeStagedGeneratedFiles(staged, generatedFiles);
    if (demo && demoPlan) assertDemoAppLibrary(demoPlan, join(staged.coreRoot, 'public/library'));
    // The staged private tree is what gets compiled, so this is the check that the internal
    // tier never entered the demo build in the first place — before Vite, before any upload.
    if (demo) assertTierLeak(staged.workspaceRoot, staged.manifest, profile, audience);
    // plan-646 F14: always an explicit boolean, and only ever true for the demo staging.
    const build = buildStep(staged.workspaceRoot, {
      extensionsEnabled: !demo && delivery?.extensions?.enabled === true,
      audience, mode, base, dryRun, projectKey, fast, demoWelcome: demo && demoWelcome === true,
      // plan-679 Phase 3: a customer / hosted-link build judges the licence policy as its DELIVERY
      // tier (the staging prunes what that tier does not carry). Without it the build ran as the
      // FULL `private` tier and an entry that only the full build carries (omniverse, `tiers:
      // ["private"]`) read as a stale exception. Never for the demo or an unscoped build.
      ...(!demo && delivery?.tier ? { noticesTier: delivery.tier } : {}),
      // Only ever true for the /dev target (assertDevFastAllowed in main); absent otherwise, so
      // every other build call is byte-for-byte what it was.
      ...(devFast === true ? { devFast: true } : {}),
      ...(timings ? { onTiming: (step, ms) => timings.mark(step, ms) } : {}),
      // plan-2588: the version line (commit, build number) is read from the SOURCE core.
      ...(roots.explicit ? { sourceRoot: roots.coreRoot } : {}),
    });
    if (!dryRun) assertProvenance(build.distDir, { mode, projectKey });
    if (!dryRun && fast) {
      const method = build.cacheMethod ? `, restored as ${build.cacheMethod === 'link' ? 'junction' : 'copy'}` : '';
      const profileTag = build.profileKey ? `profile ${String(build.profileKey).slice(0, 6)}…` : 'no profile';
      info('build-cache', `${build.cacheStatus ?? 'rebuild'}  (${profileTag}${method})`);
    }
    return { ...staged, ...build };
  });
}

//! Reports the third-party notices of a build (plan-544 F11): one log line with the mode, and a
//! loud multi-line banner when they were generated in `warn` mode or are missing. The notices
//! are dist-root files, so every channel uploads them unencrypted next to index.html. Returns
//! `{ mode, banner }` (test seam); never throws — the gate itself lives in the build.
export function reportThirdPartyNotices(distDir, { log: write = log } = {}) {
  const jsonPath = join(distDir, NOTICES_JSON);
  const present = existsSync(jsonPath) && existsSync(join(distDir, NOTICES_TXT));
  const mode = present ? readNoticesMode(jsonPath) : null;
  // A missing TXT counts as missing even when the JSON is there: the banner then reports both.
  const banner = noticesWarnBanner(present ? jsonPath : join(distDir, NOTICES_TXT), { product: 'realvirtual WEB deploy' });
  write(`  ${CYAN}${'notices'.padEnd(10)}${RESET}: ${present ? `${NOTICES_TXT} (${mode ?? 'unknown'} mode)` : 'MISSING'}`);
  if (banner) write(`${YELLOW}${banner}${RESET}`);
  return { mode, banner };
}

//! Removes a staging workspace the caller owns — unless `RV_KEEP_STAGING=1` keeps it for
//! inspection. Runs in a `finally`, so it must never throw over the error that got it there.
function releaseStaging(workspaceRoot) {
  if (!workspaceRoot || !existsSync(workspaceRoot)) return;
  if (keepStagingRequested()) {
    info('staging', `kept (RV_KEEP_STAGING=1): ${workspaceRoot}`);
    return;
  }
  try { rmSync(workspaceRoot, { recursive: true, force: true }); } catch { /* ignore */ }
}

function signGlbsInDirectory(rootDir, signing) {
  let count = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && extname(entry.name).toLowerCase() === '.glb') {
        signGlbFile(path, signing);
        count++;
      }
    }
  };
  walk(rootDir);
  return count;
}

// ─── Shared upload routine ───────────────────────────────────────────────

//! Diff-uploads all files from `localDir` to `{remotePrefix}/...`. Returns
//! { uploaded, skipped }. Atomic ordering: every non-index.html file first,
//! index.html files last (R10), so the CDN never points new HTML at missing
//! assets.
//! Which remote files a deploy may delete as stale — and which it must not touch.
//!
//! A deploy owns the TOP-LEVEL entries its own dist carries, plus explicitly
//! managed top-level names (demo projects may be empty). Everything else
//! in the listing belongs to another deploy and is never "stale" here: at the zone
//! root that is download/ (the CONNECT installer and its manifests), demo/, dev/,
//! embed/ and every 32-hex customer folder. Before this rule a plain root deploy
//! listed the whole zone and deleted every file outside dist — on 2026-09-07 that
//! took the CONNECT download, the beta manifest, the dev/ demo and three live
//! customer projects off the CDN in one run. `preserveRemotePrefixes` keeps its
//! role for the private deploy (private-assets/ lives inside the owned tree).
//!
//! Pure: entries + local rels in, { stale, foreign } out — so the rule is tested,
//! not demonstrated.
export function selectStaleEntries(entries, localRels, preserveRemotePrefixes = [], managedTopLevel = []) {
  const norm = (rel) => String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
  const localPaths = new Set(localRels.map((rel) => norm(rel).toLowerCase()));
  const localTop = new Set(localRels.map((rel) => norm(rel).split('/')[0].toLowerCase()));
  //! Explicitly managed trees remain owned when their last local file disappears (F11).
  for (const rel of managedTopLevel) localTop.add(norm(rel).split('/')[0].toLowerCase());
  const stale = [];
  const foreign = [];
  for (const entry of entries) {
    const rel = norm(entry.rel);
    if (localPaths.has(rel.toLowerCase())) continue;
    if (preserveRemotePrefixes.some((prefix) => rel.startsWith(prefix))) continue;
    if (!localTop.has(rel.split('/')[0].toLowerCase())) { foreign.push(rel); continue; }
    stale.push({ ...entry, rel });
  }
  return { stale, foreign };
}

//! Default number of parallel storage requests of one deploy (`RV_DEPLOY_CONCURRENCY`). A
//! derivation from Bunny's documented ceilings (100 connections per IP, DELETE 30 concurrent),
//! not a Bunny recommendation.
export const DEFAULT_DEPLOY_CONCURRENCY = 8;
//! Default ceiling for the summed size of files being uploaded at once
//! (`RV_DEPLOY_MAX_INFLIGHT_BYTES`): each in-flight upload holds its whole file in memory.
export const DEFAULT_MAX_INFLIGHT_BYTES = 64 * 1024 * 1024;

function positiveIntegerEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  const value = Number(String(raw).trim());
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer, got "${raw}".`);
  }
  return value;
}

//! Runs `worker(item)` over `items` in order with at most `limit` workers in flight and at most
//! `maxInflightBytes` summed `weight(item)` in flight. An item heavier than the whole budget runs
//! alone; the queue is FIFO, so it is never starved by smaller items behind it.
//!
//! Failure contract (plan-487 §2.4): after the first worker rejects no further item STARTS,
//! every worker already running is awaited, and then the first error is thrown. The caller can
//! therefore rely on "resolved = every item succeeded" and on nothing still running on reject.
export function runWithConcurrency(items, limit, worker, { weight = () => 0, maxInflightBytes = Infinity } = {}) {
  const queue = [...items];
  const maxWorkers = Math.max(1, Math.floor(limit) || 1);
  return new Promise((resolvePool, rejectPool) => {
    let next = 0;
    let inFlight = 0;
    let inFlightWeight = 0;
    let failure = null;
    let settled = false;
    const pump = () => {
      while (failure === null && next < queue.length && inFlight < maxWorkers) {
        const item = queue[next];
        const itemWeight = Math.max(0, Number(weight(item)) || 0);
        if (inFlight > 0 && inFlightWeight + itemWeight > maxInflightBytes) break;
        next++;
        inFlight++;
        inFlightWeight += itemWeight;
        Promise.resolve()
          .then(() => worker(item))
          .catch((error) => { if (failure === null) failure = { error }; })
          .finally(() => {
            inFlight--;
            inFlightWeight -= itemWeight;
            pump();
          });
      }
      if (settled || inFlight > 0) return;
      if (failure !== null) { settled = true; rejectPool(failure.error); }
      else if (next >= queue.length) { settled = true; resolvePool(); }
    };
    pump();
  });
}

//! The catalogued binaries under `localDir` whose hash changed against the
//! catalogs currently published under `remotePrefix` (plan-508 F2b) — fed to
//! `uploadDirectory` as `alwaysUploadRel`, so a same-size GLB / splat whose
//! bytes changed is uploaded even though the size diff would skip it. Called
//! INSIDE the publish lock: another deploy's catalog must not slip in between.
//! A remote catalog that is missing (first deploy) forces every catalogued file.
//! plan-778: library PROJECT manifests carry the same hashes (`library/project.json`,
//! a hosted deploy's `p/libraries/<id>/project.json`) and are diffed the same way —
//! the bundled catalog.json they replaced is gone.
export async function catalogHashDiff(client, localDir, remotePrefix) {
  const changed = await manifestHashDiff(client, localDir, remotePrefix);
  if (changed.size > 0) info('catalog', `${changed.size} catalogued file(s) with a changed sha256 — uploaded regardless of size`);
  return changed;
}

//! `deferUntilLast` (plan-508 F2b): files uploaded only after EVERY other asset
//! of this run has finished — by default each `catalog.json`. If a binary
//! fails, the pool rejects before the catalog is sent, the OLD catalog stays
//! remote, and the next run's hash diff selects the binary again. A catalog
//! that went out first would make browsers verify old bytes against new hashes.
export async function uploadDirectory(client, localDir, remotePrefix, {
  force, dryRun, alwaysUploadGlbs, preserveRemotePrefixes = [],
  alwaysUploadRel = null, deferUntilLast = isCatalogFile, uploadFirst = null,
  managedTopLevel = [], deferOrder = null,
}) {
  const local = collectLocalFiles(localDir);
  if (local.length === 0) {
    throw new Error(`No files to upload in ${localDir}`);
  }
  const concurrency = positiveIntegerEnv('RV_DEPLOY_CONCURRENCY', DEFAULT_DEPLOY_CONCURRENCY);
  const maxInflightBytes = positiveIntegerEnv('RV_DEPLOY_MAX_INFLIGHT_BYTES', DEFAULT_MAX_INFLIGHT_BYTES);

  log(`${DIM}Fetching remote file list for diff/reconcile...${RESET}`);
  const entries = await client.listRecursive(remotePrefix);
  let remoteIndex = null;
  if (!force) {
    remoteIndex = buildRemoteIndex(entries);
    info('diff', `${remoteIndex.size} remote files indexed`);
  }

  const selected = selectFilesToUpload(local, remoteIndex, { force, alwaysUploadGlbs, alwaysUploadRel: alwaysUploadRel ?? [] });
  const skipped = local.length - selected.length;

  // Atomic ordering (plan-487 §2.4). With a pool, sorting only decides when an upload STARTS;
  // what matters is when it has FINISHED. So every non-HTML file goes through the pool, the
  // pool is drained, then the deferred files (plan-508: the catalogs) one by one, and only
  // then the HTML files — index.html last.
  const isHtml = (rel) => /\.html$/i.test(rel);
  const isIndexHtml = (rel) => /(^|\/)index\.html$/i.test(rel);
  const isDeferred = typeof deferUntilLast === 'function'
    ? deferUntilLast
    : (rel) => (deferUntilLast ? [...deferUntilLast].some((d) => String(d).toLowerCase() === rel.toLowerCase()) : false);
  // `uploadFirst` (plan-759 F9): a stable partition so, e.g., a hosted deploy's
  // `p/**` enters the pool before the runtime assets. Start order only — the
  // pool still finishes files in whatever order the network allows.
  const assets = selected.filter((f) => !isHtml(f.rel) && !isDeferred(f.rel));
  if (typeof uploadFirst === 'function') {
    const first = assets.filter((f) => uploadFirst(f.rel));
    const rest = assets.filter((f) => !uploadFirst(f.rel));
    assets.length = 0;
    assets.push(...first, ...rest);
  }
  const deferred = selected.filter((f) => !isHtml(f.rel) && isDeferred(f.rel));
  //! Stable sort: equal ranks retain the existing selection order.
  if (typeof deferOrder === 'function') deferred.sort((a, b) => deferOrder(a.rel) - deferOrder(b.rel));
  const pages = selected.filter((f) => isHtml(f.rel))
    .sort((a, b) => Number(isIndexHtml(a.rel)) - Number(isIndexHtml(b.rel)));

  const prefix = (remotePrefix || '').replace(/^\/+|\/+$/g, '');
  let uploaded = 0;
  const uploadOne = async (f) => {
    const remotePath = prefix ? `${prefix}/${f.rel}` : f.rel;
    // The REAL predicate, not a second spelling of it. This regex used to list
    // `settings|models|manifest` and omit `project.json`, so the one file whose
    // always-upload matters most — the demo manifest, since plan-737 at
    // `demo-realvirtual/project.json` — was uploaded unconditionally but logged
    // as though it had been diffed. A log that disagrees with the mechanism is
    // how a manifest fix looks skipped while the rollback runbook is being read.
    const always = isHtml(f.rel) || isAlwaysUploadFile(f.rel);
    const tag = always ? `${MAGENTA}(always)${RESET}` : '';
    log(`  ${GREEN}↑${RESET} ${f.rel} ${tag} ${DIM}${humanSize(f.size)}${RESET}`);
    try {
      await client.putFile(readFileSync(f.abs), remotePath);
      uploaded++;
    } catch (ex) {
      log(`    ${RED}! upload failed${RESET} ${f.rel} ${DIM}${ex?.message ?? ex}${RESET}`);
      throw new Error(
        `Failed to upload ${f.rel}: ${ex?.message ?? ex}\n` +
        `  (rerun without --force to resume via diff)`,
      );
    }
  };

  if (selected.length > 0) {
    info('upload', `${selected.length} files, pool=${concurrency} (max ${humanSize(maxInflightBytes)} in flight)`);
  }
  // A final asset failure throws out of here after the running uploads have settled: no HTML
  // and no stale-delete follow, so the live page never points at a chunk that did not arrive.
  await runWithConcurrency(assets, concurrency, uploadOne, { weight: (f) => f.size, maxInflightBytes });
  if (assets.length > 0) log(`  ${GREEN}OK${RESET}  all assets settled`);
  for (const f of deferred) await uploadOne(f);
  for (const f of pages) await uploadOne(f);

  const { stale, foreign } = selectStaleEntries(entries, local.map((file) => file.rel), preserveRemotePrefixes, managedTopLevel);
  if (foreign.length > 0) {
    log(`  ${DIM}= ${foreign.length} remote file(s) outside this deploy's tree left untouched${RESET}`);
  }
  if (stale.length > 0) {
    log(`${DIM}Removing ${stale.length} stale file(s) under ${prefix || '(root)'}/ ...${RESET}`);
  }
  let deleteFailures = 0;
  // Same pool, capped at 8 (Bunny allows 30 concurrent deletes). The try/catch stays INSIDE
  // the worker, so the pool itself never rejects here.
  await runWithConcurrency(stale, Math.min(concurrency, DEFAULT_DEPLOY_CONCURRENCY), async (entry) => {
    const remotePath = prefix ? `${prefix}/${entry.rel}` : entry.rel;
    log(`  ${RED}-${RESET} ${entry.rel} ${DIM}(stale)${RESET}`);
    try {
      await client.deleteFile(remotePath);
    } catch (ex) {
      // A stale leftover Bunny refuses to delete (HTTP 400 "Unable to delete
      // file" on some legacy demo/models/* objects) must not abort the deploy:
      // every upload is already done at this point, and dying here skipped the
      // cache purge — the live site kept serving the OLD index.html against
      // the NEW assets (2026-09-02, /demo). Deletes are cleanup, not delivery.
      deleteFailures++;
      log(`    ${RED}! delete failed${RESET} ${DIM}${ex?.message ?? ex}${RESET}`);
    }
  });
  if (deleteFailures > 0) {
    log(`${RED}${deleteFailures} stale file(s) could not be deleted${RESET} ${DIM}— remove them via the Bunny dashboard.${RESET}`);
  }

  if (skipped > 0) log(`  ${DIM}= ${skipped} unchanged (skipped)${RESET}`);
  return { uploaded, skipped, deleted: stale.length - deleteFailures, deleteFailures };
}

// ─── Publish lock (plan-488) ─────────────────────────────────────────────

//! Default wait for a busy publish lock before the deploy gives up (`RV_DEPLOY_LOCK_TIMEOUT_SECONDS`).
export const DEFAULT_LOCK_TIMEOUT_SECONDS = 20 * 60;

//! The publish lock name for a public remote prefix. THIS IS A CONTRACT (doc-deploy.md
//! § "Automatic /dev deploys"): every local publisher — the /dev watcher, a manual
//! `/deploy-web-beta`, `/deploy-web` — derives the same name for the same CDN target, and an
//! installed watcher copy of an older version must keep agreeing with it. Scheme:
//! `rv-publish-<zone>:<prefix>`, prefix without slashes and lower-cased; the zone root is
//! `rv-publish-<zone>:` (empty prefix).
export function publishLockName(storageZone, remotePrefix) {
  const zone = String(storageZone ?? '').replace(/^\/+|\/+$/g, '').toLowerCase();
  const prefix = String(remotePrefix ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '').toLowerCase();
  return `rv-publish-${zone}:${prefix}`;
}

function nonNegativeIntegerEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || String(raw).trim() === '') return fallback;
  const value = Number(String(raw).trim());
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer (seconds), got "${raw}".`);
  }
  return value;
}

//! Acquires the publish lock for one public deploy window — or refuses the deploy.
//!
//! Order matters (plan-488 §2.8): the optional staging/build limit
//! (`RV_DEPLOY_PREPUBLISH_TIMEOUT_SECONDS`, measured from the start of deployPublic) is checked
//! IMMEDIATELY before the acquisition, so an overrun ends the deploy before the lock and before
//! any remote access. Waiting for the lock is bounded by `RV_DEPLOY_LOCK_TIMEOUT_SECONDS`.
async function acquireDeployLock(cfg, remotePrefix, { startedAt, now, acquire, pollMs }) {
  const prepublishLimit = nonNegativeIntegerEnv('RV_DEPLOY_PREPUBLISH_TIMEOUT_SECONDS', null);
  const lockTimeoutSeconds = nonNegativeIntegerEnv('RV_DEPLOY_LOCK_TIMEOUT_SECONDS', DEFAULT_LOCK_TIMEOUT_SECONDS);
  if (prepublishLimit !== null) {
    const elapsedSeconds = (now() - startedAt) / 1000;
    if (elapsedSeconds > prepublishLimit) {
      throw new Error(`Staging and build took ${Math.round(elapsedSeconds)} s, over the limit of ${prepublishLimit} s `
        + '(RV_DEPLOY_PREPUBLISH_TIMEOUT_SECONDS). Aborting before the publish lock — nothing was published.');
    }
  }
  const name = publishLockName(cfg.storageZone, remotePrefix);
  if (process.platform !== 'win32' && (process.env.RV_DEPLOY_LOCK || '').trim() === '0') {
    log(`${DIM}publish lock disabled (RV_DEPLOY_LOCK=0 on ${process.platform}) — make sure nobody else publishes to this target${RESET}`);
    return { name, release: async () => {} };
  }
  try {
    const lock = await acquire(name, {
      timeoutMs: lockTimeoutSeconds * 1000,
      ...(pollMs != null ? { pollMs } : {}),
      onWait: (lockName) => log(`${MAGENTA}waiting for publish lock ${lockName}${RESET} ${DIM}(another deploy is publishing to this target; up to ${lockTimeoutSeconds} s)${RESET}`),
    });
    info('lock', name);
    return lock;
  } catch (error) {
    if (process.platform !== 'win32') {
      throw new Error(`${error?.message ?? error} On a non-Windows machine set RV_DEPLOY_LOCK=0 to publish without the lock, `
        + 'but only when no other deploy can run against the same target.');
    }
    throw error;
  }
}

// ─── Public deploy ───────────────────────────────────────────────────────

//! Writes `generated/features.json` in this (canonical) tree before a `--demo` staging, so the
//! staged build ships `<prefix>/features.json` (plan-646 F3b/F3c). The staging never regenerates
//! it. A missing manifest or a catalog mismatch aborts the deploy. `generate` is a test seam.
export function generateDemoFeatures({ generate = generateFeatures, write = writeFileSync, out = FEATURES_JSON_FILE } = {}) {
  const json = checkedFeaturesJson(generate);
  mkdirSync(dirname(out), { recursive: true });
  write(out, json);
  log(`${DIM}features.json generated: ${out}${RESET}`);
  return out;
}

//! The staged path of the generated editions data (one of CORE_GENERATED_FILES).
export const STAGED_FEATURES_FILE = 'generated/features.json';

//! plan-2588 review finding 2: features.json of explicit SOURCE trees (a release trio), from THEIR
//! public catalog, demo project and original tier manifest. Returned, never written: the caller
//! hands it to the staging, so the canonical checkout's generated/ is never touched and a stale
//! file in the source tree is never shipped. Same failures as generateDemoFeatures.
export function demoFeaturesJson({ coreRoot, privateRoot, generate = generateFeatures }) {
  const json = checkedFeaturesJson(() => generate({ coreRoot, privateRoot }));
  log(`${DIM}features.json generated from the sources core=${coreRoot} private=${privateRoot}${RESET}`);
  return json;
}

function checkedFeaturesJson(produce) {
  let result;
  try {
    result = produce();
  } catch (error) {
    throw new Error(`features.json generation failed - deploy aborted.\n${error?.message ?? error}`);
  }
  if (!result.available) {
    throw new Error(`features.json generation failed - deploy aborted: ${result.manifestPath} not found `
      + '(a --demo deploy needs the private sibling realvirtual-WebViewer-Private~ next to this tree).');
  }
  return result.json;
}

//! Writes the generated files of an explicit-source `--demo` staging into the STAGED core.
function writeStagedGeneratedFiles(staged, generatedFiles) {
  if (typeof generatedFiles?.[STAGED_FEATURES_FILE] !== 'string') {
    throw new Error(`Explicit source roots: the --demo staging needs ${STAGED_FEATURES_FILE} generated from the sources `
      + '(deployPublic passes it); refusing to build the demo without it.');
  }
  const stagedCore = staged.coreRoot ?? join(staged.workspaceRoot, 'realvirtual-web');
  for (const [rel, text] of Object.entries(generatedFiles)) {
    const target = join(stagedCore, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}

//! Public deploy entry. `deps.stageAndBuild` and `deps.sleep` are test seams; everything after staging runs
//! inside a `try/finally` that owns the staging directory (plan-487, gate round 2 finding 1):
//! the manifest guard, an upload that finally fails and the purge can all still throw.
//! `deps.now`, `deps.acquireLock` and `deps.lockPollMs` are the publish-lock seams (plan-488);
//! `deps.probe` replaces the post-deploy probe (plan-508 F8).
//! `deps.runSmoke` replaces `runDemoSmoke` (plan-503); `opts.noSmoke` skips the smoke.
//! An own `deps.releaseMarker: null` disables ancestor discovery for isolated callers.
export async function deployPublic(cfg, opts, deps = {}) {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const remotePrefix = opts.path ?? cfg.remotePath;
  assertPublishTarget({ code: remotePrefix ?? '' }, 'deploy:public');
  // The zone root is shared with download/, demo/, dev/ and every customer folder.
  // A deploy there is a deliberate, rare act — it must be spelled out, never be the
  // result of a forgotten --path (2026-09-07). Forks publishing at their own zone
  // root pass --root once and are done.
  if (!remotePrefix && !opts.root) {
    throw new Error('Refusing to deploy to the zone root: no --path given and BUNNY_REMOTE_PATH is empty.\n'
      + '  The public demo lives at --path demo (see /deploy-web); a deliberate root deploy needs --root.');
  }
  //! Only --demo may publish explicitly marked Private projects.
  const mode = opts.demo ? 'demo' : 'public';
  // plan-587 F4: from here to the publish lock NOTHING is published, so this is the one phase in
  // which an outside deadline may kill this process. Reported before the first expensive step,
  // and re-reported at each boundary below.
  const phase = deps.reportPhase ?? reportDeployPhase;
  phase('build');
  const fast = fastBuildForPublicTarget(remotePrefix, { root: opts.root });
  assertDevFastAllowed({ devFast: opts.devFast, root: opts.root, path: remotePrefix });
  const timings = deps.timings ?? createTimings();
  if (opts.devFast) log(`${DIM}dev-fast build profile: on (RV_DEV_FAST_BUILD=1)${RESET}`);
  const demoWelcome = demoWelcomeForTarget({ demo: mode === 'demo', remotePrefix, root: opts.root });
  if (mode === 'demo') {
    log(`${DIM}demo welcome window: ${demoWelcome ? 'on' : 'off'} (target ${normalizeRemotePrefix(remotePrefix) || '(root)'})${RESET}`);
  }
  //! Preflight before generation/build, including dry runs. Stubbed staging never reads Private implicitly.
  let demoPlan = { projects: [] };
  // plan-2588: the source trees of this deploy (test seam `deps.sourceRoots`, else argv).
  const roots = deps.sourceRoots ?? sourceRoots;
  if (mode === 'demo') {
    const root = deps.root ?? roots.coreRoot;
    const release = Object.hasOwn(deps, 'releaseMarker') ? deps.releaseMarker : findReleaseMarker(root);
    // plan-2588: a named --private-root is the sibling the trio marker has to name.
    const sibling = !deps.root && roots.explicit ? roots.privateRoot : join(root, '..', 'realvirtual-WebViewer-Private~');
    let privateRoot = deps.privateRoot ?? (deps.stageAndBuild ? null : sibling);
    if (release) {
      privateRoot = release.marker?.repos?.private?.path;
      try {
        if (typeof privateRoot !== 'string' || !isAbsolute(privateRoot)
            || (process.platform === 'win32'
              ? realpathSync.native(privateRoot).toLowerCase() !== realpathSync.native(sibling).toLowerCase()
              : realpathSync.native(privateRoot) !== realpathSync.native(sibling))) throw new Error('path mismatch');
      } catch {
        throw new Error(`Demo projects: release marker ${release.path} must name the trio Private sibling ${sibling}; got ${privateRoot}`);
      }
      if (!release.marker?.repos?.private?.branch) throw new Error(`Demo projects: release marker ${release.path} has no Private release branch`);
    }
    if (privateRoot) log(`[demo-projects] Private root: ${privateRoot}${release ? ' (release trio)' : ''}`);
    const librarySources = {
      projectsDir: opts.projectsDir ?? (deps.env ?? process.env).BUNNY_PRIVATE_PROJECTS_DIR ?? join(privateRoot ?? sibling, 'projects'),
      libraries: opts.libraries ?? {},
      realvirtualLibraryDir: join(root, 'public', 'library'),
    };
    demoPlan = privateRoot ? planDemoProjects(privateRoot, { git: deps.git, librarySources }) : demoPlan;
    assertDemoAppLibrary(demoPlan, join(root, 'public/library'), deliveredAppLibraryManifest(root, { demo: true }));
    for (const line of demoProjectsReportLines(demoPlan)) log(line);
    // 2026-11-16: every demo:true project of the Private repo ships, or the deploy aborts before
    // anything is built. A stubbed staging (test seam) runs the guard only when it passes its git.
    const referenceGit = deps.demoReferenceGit ?? (deps.stageAndBuild ? null : undefined);
    if (referenceGit !== null) {
      const result = assertDemoProjectsComplete(demoPlan, privateRoot, {
        git: referenceGit, env: deps.env ?? process.env,
        referenceRef: release?.marker.repos.private.branch,
        releaseVersion: release?.marker.version,
      });
      for (const { folder, code, warning } of result.notices ?? []) {
        if (warning) { log(`NOTICE: ${warning}`); continue; }
        log(`NOTICE: demo:true project ${folder} (code ${code}) exists on origin/main but is not in ${release.marker.repos.private.branch} - pick it onto the release branch if it should ship`);
      }
    }
  }
  // plan-646: features.json comes from the original manifest, so it is generated here, not staged.
  // A stubbed staging (test seam) builds nothing, so it gets no generator unless one is passed.
  // plan-2588 review finding 2: with explicit source roots the data comes from THOSE trees (their
  // catalog, demo project and manifest) and goes into the staged tree, never into this checkout.
  let generatedFiles = null;
  const fromSources = () => {
    generatedFiles = { [STAGED_FEATURES_FILE]: demoFeaturesJson({ coreRoot: roots.coreRoot, privateRoot: roots.privateRoot }) };
  };
  const generate = deps.generateFeatures ?? (roots.explicit ? fromSources : (deps.stageAndBuild ? null : generateDemoFeatures));
  if (mode === 'demo' && generate) timings.time('features', () => generate());
  const filtered = (deps.stageAndBuild ?? stageAndBuild)({
    audience: opts.audience ?? (mode === 'demo' ? (normalizeRemotePrefix(remotePrefix) === 'demo-beta' ? 'beta' : 'demo') : 'customer'),
    mode, base: opts.base, dryRun: opts.dryRun, fast, demoWelcome, demoPlan,
    ...(opts.devFast ? { devFast: true } : {}), timings,
    ...(roots.explicit ? { sourceRoots: roots, generatedFiles } : {}),
  });
  try {
    await publishPublicBuild(cfg, opts, filtered, {
      mode,
      termsOnFirstAction: demoWelcome,
      demoPlan,
      demoProbe: deps.probeDemoProjects ?? probeDemoProjects,
      remotePrefix,
      sleep: deps.sleep ?? null,
      probe: deps.probe ?? probePublishedAssets,
      fetchImpl: deps.fetchImpl ?? opts.fetchImpl,
      lock: { startedAt, now, acquire: deps.acquireLock ?? acquirePublishLock, pollMs: deps.lockPollMs ?? null },
      runSmoke: deps.runSmoke ?? runDemoSmoke,
      reportPhase: phase,
      timings,
    });
  } finally {
    releaseStaging(filtered.workspaceRoot);
    timings.mark('total', now() - startedAt);
  }
}

// ─── Post-deploy demo smoke (plan-503) ───────────────────────────────────

//! The deploy is live, the demo smoke is red. `main()` maps it to exit 3 (not 1): the watcher
//! reads 3 as "DEPLOY OK + SMOKE FAILED" and must not back off and redeploy the same pair.
export class SmokeFailedError extends Error {
  constructor(result, url) {
    const first = result?.failures?.[0];
    super(`Smoke FAILED after deploy — the build IS live at ${url}; see ${result?.reportPath ?? '(no report)'}.`
      + `${result?.reason ? ` reason=${result.reason}` : ''}${first ? ` first: ${first.title}` : ''}`
      + ' Roll back by re-deploying the previous tag.');
    this.name = 'SmokeFailedError';
    this.exitCode = 3;
    this.result = result;
  }
}

//! Exit code of the CLI for an error that reached `main()`.
export function exitCodeFor(error) {
  return error instanceof SmokeFailedError ? 3 : 1;
}

//! The URL the smoke opens (F10): the public host plus the ACTUAL remote prefix. Not
//! `resolveSeo().pageUrl` — that exists only on the canonical path, never for `dev/` or the root.
export function smokeBaseUrl(remotePrefix, env = process.env) {
  const host = (env.RV_PUBLIC_BASE_URL || PUBLIC_BASE_URL).replace(/\/+$/, '');
  const prefix = String(remotePrefix ?? '').replace(/^\/+|\/+$/g, '');
  return prefix ? `${host}/${prefix}/` : `${host}/`;
}

//! Where the smoke writes (F8) — OUTSIDE the staging tree, which `releaseStaging()` deletes:
//! `RV_SMOKE_OUT_DIR` (the watcher: `<root>\last-smoke`), else `<repo>/.smoke/<ISO time>/`.
export function smokeOutDir(env = process.env, now = Date.now) {
  if (env.RV_SMOKE_OUT_DIR) return resolve(env.RV_SMOKE_OUT_DIR);
  return join(ROOT, '.smoke', new Date(now()).toISOString().replace(/[:.]/g, '-'));
}

//! `RV_SMOKE_PAIR` (JSON `{ web, private }`, set by the watcher) or null.
function smokePair(env = process.env) {
  if (!env.RV_SMOKE_PAIR) return null;
  try { return JSON.parse(env.RV_SMOKE_PAIR); } catch { return null; }
}

//! Runs the demo smoke against what was just published. Writes `<outDir>/expected.json`
//! (`{ pair, baseUrl, demos, fingerprint }`, from the STAGING dist — the uploaded bytes) BEFORE
//! the runner starts, so a `--retry-smoke` always has the current stand even when the runner ends
//! at runtime-missing or unreachable. A runner that throws counts as a failed smoke, never as a
//! failed deploy. Throws SmokeFailedError when the result is `failed`.
async function runPostDeploySmoke(distDir, remotePrefix, runSmoke) {
  const baseUrl = smokeBaseUrl(remotePrefix);
  const outDir = smokeOutDir();
  mkdirSync(outDir, { recursive: true });
  for (const stale of ['expected.json', 'smoke-result.json', 'playwright-report.json']) {
    try { rmSync(join(outDir, stale), { force: true }); } catch { /* best effort */ }
  }
  const expectedFile = join(outDir, 'expected.json');
  let runOpts;
  try {
    const { demos, demoProjects, fingerprint } = distFingerprint(distDir);
    writeFileSync(expectedFile, `${JSON.stringify({ pair: smokePair(), baseUrl, demos, demoProjects, fingerprint }, null, 2)}\n`);
    runOpts = { baseUrl, expectedFile, outDir, rootDir: ROOT };
  } catch (error) {
    // No demo manifest in the staging dist — the runner reports expected-unreadable itself.
    log(`${DIM}smoke: no expected stand from ${distDir} (${error?.message ?? error})${RESET}`);
    runOpts = { baseUrl, distDir, outDir, rootDir: ROOT };
  }
  info('smoke', `${baseUrl}  →  ${outDir}`);
  let result;
  try {
    result = await runSmoke(runOpts);
  } catch (error) {
    result = { status: 'failed', reason: 'crashed', failures: [{ spec: '(runner)', title: '(runner)', message: String(error?.message ?? error), attachments: [] }], reportPath: join(outDir, 'smoke-result.json') };
    try { writeFileSync(result.reportPath, `${JSON.stringify({ ...result, baseUrl, outDir }, null, 2)}\n`); } catch { /* best effort */ }
  }
  const seconds = result.durationMs != null ? ` ${(result.durationMs / 1000).toFixed(1)}s` : '';
  info('smoke', result.status === 'ok'
    ? `${GREEN}✓${RESET}${seconds}${result.flaky?.length ? ` (${result.flaky.length} flaky)` : ''}`
    : `${RED}${String(result.status).toUpperCase()}${RESET}${result.reason ? ` reason=${result.reason}` : ''}${seconds}`);
  for (const f of (result.failures ?? []).slice(0, 10)) log(`  ${RED}✗${RESET} ${f.title}: ${String(f.message).split('\n')[0]}`);
  console.log(`SMOKE_STATUS=${result.status}`);
  console.log(`SMOKE_REPORT=${result.reportPath}`);
  if (result.status === 'failed') throw new SmokeFailedError(result, baseUrl);
  return result;
}

async function publishPublicBuild(cfg, opts, filtered, { mode, termsOnFirstAction = false, demoPlan = { projects: [] }, demoProbe = probeDemoProjects, remotePrefix, sleep, probe, fetchImpl, lock: lockOptions, runSmoke, reportPhase = reportDeployPhase, timings = createTimings(() => {}) }) {
  const distDir = filtered.distDir;
  if (opts.dryRun) {
    if (!opts.force) await reportHashPreview(new BunnyClient({ ...cfg, zone: cfg.storageZone }), filtered, remotePrefix, { projects: demoPlan.projects, report: log });
    log(`${DIM}[dry-run] filtered ${mode} source staged; no build/upload performed${RESET}`);
    return;
  }
  const postprocessStarted = Date.now();
  if (!existsSync(distDir)) throw new Error(`Filtered build output not found: ${distDir}`);
  if (mode === 'demo') {
    const staged = stageDemoProjects(distDir, demoPlan);
    log(`[demo-projects] staged ${staged.projects.length} project(s) into dist; wrote ${DEMO_PROJECTS_LIST_FILE}`);
  }
  assertNoDevArtifacts(distDir);
  assertNoPublishableSource(distDir);
  reportThirdPartyNotices(distDir);

  // The DemoRealvirtual content is bundled: it lives in `public/` (models/,
  // scenes/, library/), so Vite has already copied it into dist/ as part of the
  // build. Nothing to stage here — the allowlist and scene pruning below run
  // over what the build produced.

  // Model allowlist: the public CDN must ship ONLY the official demo models
  // (prefix DemoRealvirtual*) plus the planner library — prune test/helper/stray
  // GLBs (and their hashed assets/ duplicates) before upload, and rewrite
  // models.json so the selector lists exactly what is shipped.
  const modelPrefix = (process.env.RV_PUBLIC_MODEL_PREFIX || PUBLIC_MODEL_PREFIX).trim() || PUBLIC_MODEL_PREFIX;
  // ── Who curates: the manifest, unless it is absent or overridden ──────
  //
  // Precedence, and the reason for it (plan-726 Phase 3):
  //
  //  1. `RV_PUBLIC_MODEL_PREFIX` — an operator saying "this deploy, this once".
  //     It stays the rollback lever of 5.6, so it has to outrank the file.
  //  2. `dist/project.json` `documents[]` — the demo's own statement of what it
  //     contains, and since plan-726 the same file the RUNTIME boots from.
  //  3. the built-in prefix — for a dist/ that has no manifest at all.
  //
  // The bug this removes: `DemoRobotIK.glb` is a demo model, it is listed in
  // the manifest, and it matches neither built-in prefix — so every public and
  // `--demo` deploy so far has deleted it.
  const manifestKeep = process.env.RV_PUBLIC_MODEL_PREFIX
    ? null
    : publicDemoModelAllowlist(distDir);
  if (process.env.RV_PUBLIC_MODEL_PREFIX && publicDemoModelAllowlist(distDir)) {
    log(`${DIM}RV_PUBLIC_MODEL_PREFIX is set — overriding the project.json document list${RESET}`);
  }
  const allow = applyPublicModelAllowlist(distDir, {
    prefix: modelPrefix,
    dryRun: opts.dryRun,
    ...(manifestKeep ? { keep: manifestKeep } : {}),
  });
  const curator = manifestKeep ? 'project.json documents[]' : `prefix "${modelPrefix}*"`;
  log(`${DIM}Public model allowlist (${curator}): `
    + `${allow.kept.length} kept, ${allow.dropped.length} pruned`
    + `${allow.droppedAssets.length ? ` (+${allow.droppedAssets.length} hashed)` : ''}${RESET}`);
  for (const f of allow.kept) log(`  ${GREEN}keep${RESET} models/${f}`);
  for (const f of allow.dropped) log(`  ${RED}prune${RESET} models/${f}`);
  if (allow.kept.length === 0) {
    log(`  ${RED}⚠ no model matches ${curator} — the public selector will be empty${RESET}`);
  }

  // Test-scene guard: example scenes named "Test*" are repo/dev-only fixtures —
  // prune them (file + index.json entry) so they never ship to the public demo.
  const scenePrefix = (process.env.RV_PUBLIC_TEST_SCENE_PREFIX || PUBLIC_TEST_SCENE_PREFIX).trim() || PUBLIC_TEST_SCENE_PREFIX;
  const scenes = applyPublicScenePruning(distDir, { prefix: scenePrefix, dryRun: opts.dryRun });
  if (scenes.dropped.length) {
    log(`${DIM}Public scene pruning (prefix "${scenePrefix}*"): `
      + `${scenes.kept.length} kept, ${scenes.dropped.length} pruned${RESET}`);
    for (const f of scenes.dropped) log(`  ${RED}prune${RESET} scenes/${f}`);
  }

  // ── The contradiction guard (plan-726 F5) ────────────────────────────
  //
  // Runs AFTER both pruning passes, because the question is about the artifact
  // that is actually going to be uploaded — not about what the build produced.
  // It covers `models/` and `scenes/` together: the two are pruned by two
  // unrelated passes (an allowlist and a filename prefix), and a manifest names
  // documents in both.
  //
  // It throws. A missing document is a 404 that only the visitor ever sees:
  // the manifest boots the demo, so the very first thing a first-time visitor
  // does is ask for `settings.defaultModel`. Shipping that broken is strictly
  // worse than not shipping.
  //
  // PUBLIC path only, on purpose. A private customer deploy publishes no root
  // `project.json` at all (its manifest travels through `private-assets/`), so
  // the same call there would either be vacuous or, worse, start asserting
  // things about a customer's manifest that this plan never reasoned about.
  if (!opts.dryRun) {
    const misses = publicDemoManifestMisses(distDir);
    if (misses.length > 0) {
      throw new Error(
        'The deploy manifest names documents that are not in the build output:\n'
        + misses.map((p) => `  - ${p}`).join('\n')
        + '\n\nEither add them to public/demo-realvirtual/, or remove them from'
        + ' public/demo-realvirtual/project.json.'
        + ' (A case-only mismatch counts: the storage zone is case-sensitive.)',
      );
    }
  }

  // Sign only the final public artifact set, after all allowlist/pruning
  // mutations. Re-signing is deliberately size-preserving, so signed GLBs
  // must bypass the CDN's size-only diff.
  const compression = await compressStagedGlbs(distDir, { ...opts.compress, cli: opts.draco, channel: 'demo' });
  reportPublishDraco(compression, log);
  const signing = loadSigningConfig();
  if (signing) {
    const signedCount = signGlbsInDirectory(distDir, signing);
    log(`${DIM}GLB provenance: signed ${signedCount} public GLB file(s)${RESET}`);
  } else {
    log(`${DIM}GLB provenance: RV_SIGN_PRIVATE_KEY not configured; models remain unsigned${RESET}`);
  }

  stampProjectDocumentRows(distDir);

  // Catalog hashes (plan-508 F2): stamped from the bytes that ship — AFTER the
  // signing above, which changes every GLB at the same size. `prebuild` stamped
  // the unsigned dev bytes; left alone, every signed library GLB would be a
  // "hash mismatch" in every browser.
  if (existsSync(join(distDir, PROBE_MISSING_ASSET))) {
    throw new Error(`Refusing to deploy: ${PROBE_MISSING_ASSET} exists in the build output — `
      + 'that path is reserved for the post-deploy probe and must stay missing.');
  }
  const stamp = stampCatalogHashes(distDir);
  if (stamp.catalogs > 0) log(`${DIM}Catalog hashes: stamped ${stamp.stamped} entr${stamp.stamped === 1 ? 'y' : 'ies'} in ${stamp.catalogs} catalog(s)${RESET}`);

  // GA injection (R2): inject only into the deployed settings.json, never commit it.
  injectGaIntoSettings(join(distDir, 'settings.json'), cfg.googleAnalyticsId, opts.dryRun);
  // News injection: public-hosted artifact only; private/customer paths stay fail-closed.
  injectNewsIntoSettings(join(distDir, 'settings.json'), cfg.newsApiUrl, opts.dryRun);
  // Sharing (Thomas 2026-11-09): every `--demo` build (/demo, /demo-beta, /dev) has
  // "Enable model sharing" on until the visitor switches it off. Deployment config, not a
  // hostname check in code; plain public and every private/customer build stay off.
  if (mode === 'demo') {
    const wrote = injectShareIntoSettings(join(distDir, 'settings.json'), { default: true }, opts.dryRun);
    log(`${DIM}${opts.dryRun ? '[dry-run] would set' : wrote ? 'set' : 'could not set (no settings.json)'} share.default=true in the demo settings.json${RESET}`);
  }

  // Deferred terms (Thomas 2026-11-27, legal sign-off on "may the public demo start without a
  // consent dialog": "Ja darf sie"): ONLY the public demo (`--demo --path demo`, the same decision
  // as the welcome window: demoWelcomeForTarget) starts without the blocking terms gate and asks
  // on the first data-sending action. /dev, /demo-beta, plain public and every private, customer
  // or hosted build keep the gate at start. Operator switch without a rebuild: set
  // "termsOnFirstAction": false in the deployed settings.json.
  if (mode === 'demo') {
    const wrote = injectTermsOnFirstActionIntoSettings(join(distDir, 'settings.json'), termsOnFirstAction === true, opts.dryRun);
    log(`${DIM}deferred terms (termsOnFirstAction): ${termsOnFirstAction === true ? (opts.dryRun ? '[dry-run] would set' : wrote ? 'set' : 'could not set (no settings.json)') : 'off (not the public demo target)'}${RESET}`);
  }

  // SEO artifacts: only the canonical public path (default "demo") is indexable —
  // it gets canonical/OG URL tags + sitemap.xml + robots.txt. Every other
  // non-root public prefix (e.g. "dev") is noindexed so it never shadows the
  // canonical demo in search results. RV_SEO=0 disables all of this.
  const seo = resolveSeo(remotePrefix);
  if (seo.mode === 'canonical') {
    injectSeoTags(distDir, { pageUrl: seo.pageUrl, dryRun: opts.dryRun });
    seo.robots = writeSeoArtifacts(distDir, { pageUrl: seo.pageUrl, dryRun: opts.dryRun }).robots;
    log(`${DIM}SEO: canonical ${seo.pageUrl} + sitemap.xml + robots.txt${opts.dryRun ? ' [dry-run]' : ''}${RESET}`);
  } else if (seo.mode === 'noindex') {
    injectNoindex(join(distDir, 'index.html'), { dryRun: opts.dryRun });
    log(`${DIM}SEO: noindex injected (non-canonical public path "${seo.prefix}" — canonical is "${seo.canonicalPath}")${RESET}`);
  }

  log('');
  log(`${MAGENTA}realvirtual WebViewer · Bunny Deploy${RESET}`);
  info('mode', opts.demo ? 'demo  (commercial code · public demo content)' : 'public');
  info('zone', `${cfg.storageZone}  region ${cfg.region}`);
  info('remote', `${remotePrefix || '(root)'}/`);

  const client = new BunnyClient({
    region: cfg.region, zone: cfg.storageZone, storageKey: cfg.storageKey,
    accountKey: cfg.accountKey, pullZoneId: cfg.pullZoneId, dryRun: opts.dryRun, log, sleep,
  });

  // The publish window (plan-488 §2.3): from BEFORE the remote listing to AFTER the purge, the
  // root robots.txt PUT included. Two publishers to the same target interleaving here corrupt
  // it — the second one's listing sees the first one's fresh assets and its stale-delete removes
  // them. Nothing above this line touched the remote.
  timings.mark('postprocess', Date.now() - postprocessStarted);
  const lock = await timings.time('lock-wait', () => acquireDeployLock(cfg, remotePrefix, lockOptions));
  let uploaded;
  let skipped;
  try {
    // plan-508 F2b: inside the lock, before the upload — the catalog published
    // RIGHT NOW is the baseline, and nobody else can change it until we are done.
    // plan-587 F4: the remote is about to change. From here on an outside kill would leave a
    // half-published target behind, so the phase file stops saying `build`.
    reportPhase('upload');
    const alwaysUploadRel = opts.force ? [] : await catalogHashDiff(client, distDir, remotePrefix);
    ({ uploaded, skipped } = await timings.time('upload', () => uploadDirectory(client, distDir, remotePrefix, {
      ...opts,
      alwaysUploadGlbs: !!signing,
      alwaysUploadRel,
      ...(mode === 'demo' ? {
        managedTopLevel: DEMO_MANAGED_TOP_LEVEL,
        deferUntilLast: (rel) => isCatalogFile(rel) || demoUploadRank(rel) > 0,
        deferOrder: demoUploadRank,
      } : {}),
    })));

    // Crawlers only honor /robots.txt at the DOMAIN ROOT — when the canonical
    // deploy lives under a sub-path (demo/), a root copy referencing the absolute
    // sitemap URL must exist too. The dist/ copy under the sub-path is harmless.
    if (seo.mode === 'canonical' && seo.prefix && seo.robots) {
      log(`  ${GREEN}↑${RESET} robots.txt ${MAGENTA}(zone root)${RESET}`);
      await client.putFile(Buffer.from(seo.robots, 'utf8'), 'robots.txt');
    }

    await timings.time('purge', () => maybePurge(client, uploaded, opts));
    // plan-587 F4: the bytes are up and the cache is purged — the build IS live. Everything
    // after this point only CHECKS it, which is exactly why a timeout must not kill it.
    reportPhase('published');

    // plan-508 F8: prove on the live host that a missing asset is a 404 without
    // HTML, that the catalog arrived byte-for-byte and that the first asset
    // hashes to its catalog entry. Still inside the lock — what is probed is
    // exactly what this run published.
    await timings.time('documents', () => verifyPublishedDocuments({ distDir, baseUrl: publicBaseUrlFor(remotePrefix), fetchImpl, ...(sleep ? { sleep } : {}) }));
    await timings.time('probe', () => runPublishProbe(distDir, remotePrefix, opts, probe));
    if (mode === 'demo' && !opts.skipProbe) {
      const baseUrl = publicBaseUrlFor(remotePrefix);
      const result = await demoProbe({ baseUrl, distDir, plan: demoPlan, ...(sleep ? { sleep } : {}) });
      for (const line of result.checks) log(`  ${GREEN}✓${RESET} ${DIM}${line}${RESET}`);
      if (!result.ok || result.findings.length > 0) {
        throw new Error(`Post-deploy demo-project probe failed for ${baseUrl}:\n`
          + result.findings.map((line) => `  - ${line}`).join('\n'));
      }
    }

    // plan-503: the demo smoke runs after the purge and the plan-508 probe, INSIDE the
    // publish lock, so no second publisher changes the target while it is being checked.
    // A failed probe (exit 1) stops before the smoke. `--dry-run` returned above.
    if (opts.noSmoke) {
      info('smoke', 'skipped (--no-smoke)');
      console.log('SMOKE_STATUS=skipped');
    } else {
      info('uploaded', `${uploaded} uploaded, ${skipped} unchanged — the build is live; running the demo smoke`);
      reportPhase('smoke');
      await timings.time('smoke', () => runPostDeploySmoke(distDir, remotePrefix, runSmoke ?? runDemoSmoke));
    }
  } finally {
    await lock.release();
  }
  info('done', `${uploaded} uploaded, ${skipped} unchanged`);
}

//! The public base URL a remote prefix is served under (`https://web.realvirtual.io/demo/`).
export function publicBaseUrlFor(remotePrefix) {
  const host = (process.env.RV_PUBLIC_BASE_URL || PUBLIC_BASE_URL).replace(/\/+$/, '');
  const prefix = (remotePrefix || '').replace(/^\/+|\/+$/g, '');
  return prefix ? `${host}/${prefix}/` : `${host}/`;
}

//! Verify the published manifests and start documents against this deploy, inside its lock (F9).
export async function probeDemoProjects({ baseUrl, distDir, plan, fetchImpl = fetch,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  return retryPublishProbe(() => probeDemoProjectsOnce({ baseUrl, distDir, plan, fetchImpl }), { sleep });
}

async function probeDemoProjectsOnce({ baseUrl, distDir, plan, fetchImpl }) {
  const findings = [];
  const checks = [];
  const done = () => ({ ok: findings.length === 0, findings, checks });
  if (plan.projects.length === 0) return done();
  const base = String(baseUrl).replace(/\/+$/, '') + '/';
  const request = (rel, method) => fetchImpl(base + rel.split('/').map(encodeURIComponent).join('/'), {
    method, redirect: 'follow', signal: AbortSignal.timeout(300_000), headers: { 'Cache-Control': 'no-cache' },
  });
  const compareText = async (rel) => {
    try {
      const local = readFileSync(join(distDir, rel), 'utf8');
      const response = await request(rel, 'GET');
      if (response.status !== 200) findings.push(`GET ${rel} answered HTTP ${response.status}`);
      else if (await response.text() !== local) findings.push(`${rel} on the host differs from the build output`);
      else checks.push(`${rel} -> 200, text-equal to dist`);
    } catch (error) { findings.push(`GET ${rel} failed: ${error.message}`); }
  };
  for (const project of plan.projects) {
    const prefix = `projects/${project.code}/`;
    await compareText(prefix + 'project.json');
    try {
      const manifest = withDerivedDocuments(JSON.parse(readFileSync(join(distDir, prefix, 'project.json'), 'utf8')));
      const startId = manifest.settings?.start?.document;
      const start = project.startDocument ?? (startId != null
        ? manifest.documents?.find((doc) => doc.id === startId)?.path
        : manifest.settings?.defaultModel);
      if (!start) throw new Error('No start document in the project manifest');
      const rel = prefix + start;
      const response = await request(rel, 'HEAD');
      if (response.status !== 200) findings.push(`HEAD ${rel} answered HTTP ${response.status}`);
      else checks.push(`${rel} -> 200 (HEAD)`);
    } catch (error) { findings.push(`${prefix}start document probe failed: ${error.message}`); }
  }
  await compareText(DEMO_PROJECTS_LIST_FILE);
  return done();
}

//! Runs the post-deploy probe (plan-508 F8) and throws — exit 1 — on any finding.
//! `--skip-probe` (or `--dry-run`) skips it with a visible line. `probe` is the
//! test seam (default `probePublishedAssets`).
async function runPublishProbe(distDir, remotePrefix, opts, probe = probePublishedAssets) {
  if (opts.dryRun) return;
  if (opts.skipProbe) {
    info('probe', `${DIM}skipped (--skip-probe)${RESET}`);
    return;
  }
  const baseUrl = publicBaseUrlFor(remotePrefix);
  const result = await probe({ baseUrl, distDir });
  for (const line of result.checks) log(`  ${GREEN}✓${RESET} ${DIM}${line}${RESET}`);
  if (!result.ok) {
    for (const line of result.findings) log(`  ${RED}✗${RESET} ${line}`);
    throw new Error(`Post-deploy probe failed for ${baseUrl}:\n`
      + result.findings.map((f) => `  - ${f}`).join('\n')
      + '\n  (the upload itself finished; fix the host / catalog and redeploy, or pass --skip-probe for an offline run)');
  }
  info('probe', `${GREEN}✓${RESET} ${baseUrl}`);
}

//! Resolves the SEO treatment for a public deploy from env + remote prefix:
//! { mode: 'canonical' | 'noindex' | 'off', pageUrl?, prefix, canonicalPath }.
//! Root deploys ('' prefix, e.g. forks publishing at their zone root) are left
//! untouched unless RV_SEO_CANONICAL_PATH is explicitly set to ''.
function resolveSeo(remotePrefix) {
  const prefix = (remotePrefix || '').replace(/^\/+|\/+$/g, '');
  const canonicalPath = (process.env.RV_SEO_CANONICAL_PATH ?? SEO_CANONICAL_PATH)
    .replace(/^\/+|\/+$/g, '');
  if ((process.env.RV_SEO || '').trim() === '0') {
    return { mode: 'off', prefix, canonicalPath };
  }
  if (prefix === canonicalPath) {
    const host = (process.env.RV_PUBLIC_BASE_URL || PUBLIC_BASE_URL).replace(/\/+$/, '');
    const pageUrl = prefix ? `${host}/${prefix}/` : `${host}/`;
    return { mode: 'canonical', pageUrl, prefix, canonicalPath };
  }
  if (prefix) {
    return { mode: 'noindex', prefix, canonicalPath };
  }
  return { mode: 'off', prefix, canonicalPath };
}

// ─── Private deploy ──────────────────────────────────────────────────────

export async function deployPrivate(cfg, opts, deps = {}) {
  const projectsDir = opts.projectsDir;
  if (!projectsDir) {
    throw new Error('Private deploy requires --projects-dir <dir> (or BUNNY_PRIVATE_PROJECTS_DIR env)');
  }

  if (opts.list) {
    listPrivateProjects(projectsDir);
    return;
  }
  if (!opts.project) {
    throw new Error('Private deploy requires --project <name> (or --list to enumerate)');
  }

  const projectDir = resolvePrivateProjectDir(projectsDir, opts.project);
  // Mandatory gate before anything is built or uploaded (F10 / B12). A CDN
  // upload is not undoable: whatever reaches the pull zone stays there until the
  // next deploy, so a secret or a broken manifest has to be caught here rather
  // than noticed afterwards.
  assertValidProject(projectDir, `project "${opts.project}"`);
  const project = loadProject(projectDir); // validates code + name (R6)
  assertPublishTarget(project, 'deploy:private');
  const librarySources = { projectsDir, libraries: opts.libraries ?? {} };
  assertProjectDistributable(projectDir, librarySources, 'deploy:private', { onlinePublish: true });
  const steps = { prepareHostedDeployment, stageAndBuild, ...deps };
  const prepared = await steps.prepareHostedDeployment({
    privateRoot: dirname(projectsDir), projectKey: requireFolderName(projectDir),
    baseUrl: publicBaseUrlFor(project.code), env: process.env, dryRun: opts.dryRun,
    rotateFragment: opts.rotateFragment, fetchImpl: opts.fetchImpl ?? fetch,
  });
  // plan-778 F15: library projects are found by id in --projects-dir, or named by --library <id>=<folder>.
  opts.librarySources = librarySources;
  const filtered = steps.stageAndBuild({ audience: 'customer', mode: 'private', projectDir, base: opts.base, dryRun: opts.dryRun, demoWelcome: false, onlinePublish: true, librarySources });
  try {
    await publishPrivateBuild(cfg, opts, { project, projectDir, filtered, prepared }, deps);
  } finally {
    releaseStaging(filtered.workspaceRoot);
  }
}

export async function publishPrivateBuild(cfg, opts, { project, projectDir, filtered, prepared }, deps = {}) {
  const filteredProjectDir = join(filtered.workspaceRoot, 'projects', requireFolderName(projectDir));
  opts.dist = filtered.distDir;
  if (!opts.dryRun && !existsSync(opts.dist)) throw new Error(`Filtered build output not found: ${opts.dist}`);
  if (!opts.dryRun) assertNoDevArtifacts(opts.dist);
  if (!opts.dryRun) reportThirdPartyNotices(opts.dist);

  log('');
  log(`${MAGENTA}realvirtual WebViewer · Bunny Deploy${RESET}`);
  info('mode', `private  project "${project.name}" (code ${project.code.slice(0, 8)}…)`);
  info('zone', `${cfg.storageZone}  region ${cfg.region}`);
  info('remote', `${project.code}/`);

  const client = deps.client ?? new BunnyClient({
    region: cfg.region, zone: cfg.storageZone, storageKey: cfg.storageKey,
    accountKey: cfg.accountKey, pullZoneId: cfg.pullZoneId, dryRun: opts.dryRun, log,
  });

  const { encryption, fragmentB64, customer, hosted, fragmentInRegister } = prepared;
  if (encryption) {
    info('encrypt', `AES-256-GCM · ${hosted.mode} · ${hosted.source ?? 'generated'}`);
  } else {
    log(`${RED}Unencrypted hosted deploy:${RESET} ${DIM}no hosted.password in the register and no RV_DEPLOY_PASSWORD — every GLB goes out in plaintext.${RESET}`);
  }
  const signing = loadSigningConfig();
  if (signing) {
    info('sign', signing.customerCert ? `Ed25519 · customer ${signing.customerCert.org}` : 'Ed25519 · realvirtual root');
  } else {
    log(`${DIM}GLB provenance: RV_SIGN_PRIVATE_KEY not configured; models remain unsigned${RESET}`);
  }

  let totalUploaded = 0;
  let totalSkipped = 0;
  let stagingDir = null;
  let compression = [];
  try {
    if (opts.dryRun) {
      if (!opts.force) await reportHashPreview(new BunnyClient({ ...cfg, zone: cfg.storageZone }), filtered, project.code, { projectDir: filteredProjectDir, report: log });
      log(`${DIM}[dry-run] would stage project + upload to ${project.code}/${RESET}`);
    } else {
      assertNoPublishableSource(opts.dist);
      let encryptedRels = [];
      stagingDir = await (deps.stageHostedProject ?? stageHostedProject)({
        distDir: opts.dist,
        projectDir: filteredProjectDir,
        encryption,
        signing,
        compress: { ...opts.compress, cli: opts.draco },
        librarySources: opts.librarySources ?? null,
        onlinePublish: true,
        onLog: (line) => log(`${DIM}${line}${RESET}`),
        onReport: (report) => {
          encryptedRels = report.encrypted ?? [];
          compression = report.compression ?? [];
          printHostedPreflight(report, project);
        },
      });
      assertNoPublishableSource(stagingDir);
      info('staging', stagingDir);
      // plan-508 F2: staging signed (and possibly encrypted) the GLBs — the
      // catalog hash must describe the bytes the browser will fetch.
      const stamp = stampCatalogHashes(stagingDir);
      if (stamp.catalogs > 0) log(`${DIM}Catalog hashes: stamped ${stamp.stamped} entr${stamp.stamped === 1 ? 'y' : 'ies'} in ${stamp.catalogs} catalog(s)${RESET}`);

      // Private customer deploys live on unguessable {code}/ URLs and must never
      // be indexed. A robots.txt below the domain root has no effect — the meta
      // tag is the mechanism that works at any path. (index.html stays plaintext
      // even in encrypted deploys; only GLBs are encrypted.)
      injectNoindex(join(stagingDir, 'index.html'));
      log(`${DIM}SEO: noindex injected (private deploy)${RESET}`);

      // ONE pass: runtime + p/ (plan-759 F9). Envelope GLBs must bypass the size
      // diff: a fresh salt gives a new ciphertext at identical size. settings.json
      // is deferred to the end with the catalogs: it names the probe of THIS
      // publish, so it must not go live before the GLBs it belongs to.
      // plan-596 SOL #1: every file the staging encrypted (GLB AND project
      // AASX / aasx/index.json) is uploaded regardless of size — p/-relative
      // report paths become staging-relative here and join the catalog diff.
      // plan-778 review D14: p/project.json is deferred too — it names the libraries
      // under p/libraries/, so it must not go live before their manifests and GLBs.
      const p1 = await uploadDirectory(client, stagingDir, project.code, {
        ...opts,
        alwaysUploadGlbs: !!encryption || !!signing,
        alwaysUploadRel: opts.force
          ? []
          : hostedForcedUploadRels(encryptedRels, await catalogHashDiff(client, stagingDir, project.code)),
        deferUntilLast: (rel) => isCatalogFile(rel) || /^settings\.json$/i.test(rel) || /^p\/project\.json$/i.test(rel),
        uploadFirst: (rel) => rel.startsWith('p/'),
      });
      totalUploaded += p1.uploaded;
      totalSkipped += p1.skipped;

      // The {code}/ folder is owned in full: whatever the staging did not
      // produce is gone — including a previous layout's models/, models.json
      // and private-assets/ (D8). The snapshot IS the staging listing, never a
      // second rule.
      const expected = expectedHostedSnapshot(stagingDir);
      const deleted = await reconcileRemoteSnapshot(client, project.code, expected);
      if (deleted > 0) log(`${DIM}Remote reconcile removed ${deleted} file(s) not in this publish.${RESET}`);

      // lastPublished only after the reconcile (R9).
      await maybePurge(client, totalUploaded, opts);
      await verifyPublishedDocuments({ distDir: stagingDir, baseUrl: publicBaseUrlFor(project.code), fetchImpl: deps.fetchImpl ?? opts.fetchImpl, sleep: deps.sleep });
      (deps.writeLastPublished ?? writeLastPublished)(projectDir, project, documentCompressionProvenance(compression, stagingDir));
    }
  } finally {
    if (stagingDir && existsSync(stagingDir)) {
      try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  info('done', `${totalUploaded} uploaded, ${totalSkipped} unchanged`);
  printHostedLink({ baseUrl: publicBaseUrlFor(project.code), hosted, fragmentB64, customer, fragmentInRegister,
    dryRun: opts.dryRun, printLink: opts.printLink, linkWithPassword: opts.linkWithPassword });
}

//! The preflight a hosted deploy prints (plan-759 F10): every document the
//! manifest lists, every file the deny list removed, every skipped symlink.
function printHostedPreflight(report, project) {
  const documents = Array.isArray(project?.documents) ? project.documents : [];
  log(`${DIM}Preflight: ${report.copied.length} file(s) under p/, ${documents.length} document(s) in project.json${RESET}`);
  for (const doc of documents) {
    const want = String(doc.path ?? '').replace(/\\/g, '/').replace(/^\.?\//, '').toLowerCase();
    const present = report.copied.some((rel) => rel.toLowerCase() === want);
    log(`  ${present ? GREEN + '·' : RED + '?'}${RESET} ${doc.path}${present ? '' : DIM + '  (declared, not on disk)' + RESET}`);
  }
  for (const d of report.denied) log(`  ${DIM}- ${d.rel}  (${d.reason})${RESET}`);
  for (const rel of report.symlinks) log(`  ${RED}- ${rel}${RESET} ${DIM}(symlink, never followed)${RESET}`);
  for (const rel of report.oversized) log(`  ${RED}! ${rel}${RESET} ${DIM}(larger than 256 MB — decrypts on the customer's main thread)${RESET}`);
  if (report.encrypted.length > 0) log(`  ${DIM}${report.encrypted.length} GLB(s) encrypted in place${RESET}`);
}

function requireFolderName(projectDir) {
  return join(projectDir).split(/[\\/]/).filter(Boolean).pop();
}

//! Records this Bunny publish in the project manifest (plan-700 §2.8 / B15).
//! `lastPublished` used to be ONE field for all three targets, so this write
//! erased the record of the CONNECT embed every time. It is still written, as
//! a mirror of the most recent publish; the per-target truth now lives under
//! `provenance.lastPublishedBy['bunny-private']`.
function writeLastPublished(projectDir, project, documents = []) {
  recordPublishProvenance(projectDir, 'bunny-private', {
    version: viewerVersion(),
    code: project?.code,
    layout: 'hosted-v2',
    documents,
  });
}

//! The viewer version being published, from the WebViewer's own package.json.
//! Absent/unreadable is not a deploy failure — the provenance entry simply
//! carries no version rather than aborting an upload that already happened.
function viewerVersion() {
  try {
    return JSON.parse(readFileSync(join(sourceCoreRoot(), 'package.json'), 'utf8')).version ?? '';
  } catch {
    return '';
  }
}

function resolvePrivateProjectDir(projectsDir, projectName) {
  const all = discoverPrivateProjects(projectsDir);
  // Match by exact project name, then by sanitized folder name.
  const byName = all.find((p) => p.project.name === projectName);
  if (byName) return byName.projectDir;
  const sanitized = sanitizeDemoName(projectName);
  const byFolder = all.find((p) => p.folderName === sanitized || p.folderName === projectName);
  if (byFolder) return byFolder.projectDir;
  const direct = join(projectsDir, projectName);
  if (existsSync(join(direct, 'project.json'))) return direct;
  throw new Error(`Private project "${projectName}" not found under ${projectsDir}`);
}

function listPrivateProjects(projectsDir) {
  const all = discoverPrivateProjects(projectsDir);
  log('');
  log(`${MAGENTA}Private projects in ${projectsDir}${RESET}`);
  if (all.length === 0) {
    log(`  ${DIM}(none)${RESET}`);
    return;
  }
  for (const { project, folderName } of all) {
    const last = project.lastPublished ? project.lastPublished : 'never';
    log(`  ${folderName.padEnd(28)} ${DIM}code ${project.code.slice(0, 8)}…  published ${last}${RESET}`);
  }
}

// ─── GA injection + purge helpers ────────────────────────────────────────

//! Injects the GA4 id into a settings.json on disk (deployed artifact only).
//! Empty id → no-op (committed settings.json stays clean). R2 / O5.
function injectGaIntoSettings(settingsPath, gaId, dryRun) {
  if (!gaId) return;
  if (!existsSync(settingsPath)) return;
  if (dryRun) {
    log(`${DIM}[dry-run] would inject GA id into ${settingsPath}${RESET}`);
    return;
  }
  const s = JSON.parse(readFileSync(settingsPath, 'utf8'));
  s.analytics = s.analytics || {};
  s.analytics.googleAnalyticsId = gaId;
  writeFileSync(settingsPath, JSON.stringify(s, null, 2));
  log(`${DIM}GA4 id injected into ${settingsPath}${RESET}`);
}

//! Purges the pull-zone cache once, but only if files were uploaded and purge
//! isn't suppressed (--no-purge). Mirrors C# (uploadedCount>0 + creds set).
async function maybePurge(client, uploadedCount, opts) {
  if (opts.noPurge) {
    info('purge', 'skipped (--no-purge)');
    return;
  }
  if (uploadedCount <= 0) {
    info('purge', 'skipped (nothing uploaded)');
    return;
  }
  const ok = await client.purge();
  info('purge', ok ? `${GREEN}✓${RESET}` : `${DIM}skipped${RESET}`);
}

// ─── main ────────────────────────────────────────────────────────────────

async function main() {
  // plan-2588: --core-root/--private-root/--connect-root name the trees to stage and publish; the
  // release marker, the env file and the version are then read from the named core.
  sourceRoots = resolveSourceRoots(args, ROOT);
  if (sourceRoots.explicit) {
    log(`${DIM}tool ${ROOT}; sources core=${sourceRoots.coreRoot} private=${sourceRoots.privateRoot} connect=${sourceRoots.connectRoot}${RESET}`);
  }
  const ctx = releaseContext({ root: sourceCoreRoot(), env: process.env });
  loadDotEnv(); // explicit external credentials or local dotenv (CI env still wins)
  if (hasFlag('no-build')) {
    throw new Error('--no-build is disabled: deploys must build from filtered staging.');
  }
  const opts = {
    private: hasFlag('private'),
    draco: parseDracoArguments(args),
    demo: hasFlag('demo'),
    audience: getArg('audience', null),
    project: getArg('project', null),
    list: hasFlag('list'),
    path: getArg('path', null),
    dist: getArg('dist', join(ROOT, 'dist')),
    projectsDir: getArg('projects-dir', process.env.BUNNY_PRIVATE_PROJECTS_DIR || null),
    base: getArg('base', null),
    root: hasFlag('root'),
    force: hasFlag('force'),
    dryRun: hasFlag('dry-run'),
    printLink: hasFlag('print-link'),
    rotateFragment: hasFlag('rotate-fragment'),
    linkWithPassword: hasFlag('link-with-password'),
    noPurge: hasFlag('no-purge'),
    skipProbe: hasFlag('skip-probe'),
    noSmoke: hasFlag('no-smoke'),
    devFast: hasFlag('dev-fast'),
    // plan-778 F15: repeatable --library <projectId>=<folder> (private and demo deploys).
    libraries: parseLibrarySourceArgs(args).libraries,
  };
  const problems = releaseDeployProblems({ ctx, env: process.env, projectsDir: opts.projectsDir });
  // plan-2588 review round 2, finding 1: explicit roots own the projects; a contradicting
  // --projects-dir / BUNNY_PRIVATE_PROJECTS_DIR or marker is refused here, before any build.
  problems.push(...explicitProjectsDirProblems(sourceRoots, { projectsDir: getArg('projects-dir', null),
    envProjectsDir: process.env.BUNNY_PRIVATE_PROJECTS_DIR || null, releasePrivateRoot: ctx?.privateRoot ?? null }));
  if (problems.length) throw new Error(problems.join('\n'));
  if (ctx) {
    console.log(`[deploy] private repo from ${ctx.privateRoot} (release trio)`);
    if (!opts.projectsDir) opts.projectsDir = ctx.projectsDir;
    console.log(`[deploy] projects from ${opts.projectsDir} (release trio)`);
  } else if (sourceRoots.explicit && !opts.projectsDir) {
    // plan-2588: a named private tree is also where its projects are.
    opts.projectsDir = join(sourceRoots.privateRoot, 'projects');
  }
  assertSaneBase(opts.base);
  assertDevFastAllowed(opts);
  if (opts.private && opts.demo) {
    throw new Error('--demo and --private are different deploy forms: --demo publishes the '
      + 'commercial code on the PUBLIC demo content, --private publishes one customer project. '
      + 'Pick one.');
  }

  // --list does not need full credentials.
  if (opts.private && opts.list) {
    if (!opts.projectsDir) throw new Error('--list requires --projects-dir <dir>');
    listPrivateProjects(opts.projectsDir);
    return;
  }

  const cfg = loadConfig(process.env);

  if (opts.private) {
    await deployPrivate(cfg, opts);
  } else {
    await deployPublic(cfg, opts);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(`${RED}Error:${RESET} ${e?.message ?? e}`);
    process.exit(exitCodeFor(e));
  });
}
