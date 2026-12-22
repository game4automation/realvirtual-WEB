// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Customer source-delivery primitives. All generated workspaces are assembled
 * from allowlisted inputs before a build is allowed to run.
 */

import { assertLfsPointer, hasLfsFilter, LFS_POINTER_PREFIX } from './_web-dist.mjs';
export { assertBuildProvenance, assertLfsPointer } from './_web-dist.mjs';
import { stageExtensions } from './lib/rv-extension-delivery.mjs';
import { stageWasmSourceTree, wasmOwnerPath } from './lib/rv-wasm-staging.mjs';
import { resolveTier, featureTier, deliverableFeatures, deliverableSourceExcludes } from './lib/rv-deliverable-features.mjs';
import { renderCustomerWorkspacePlugins } from './lib/feature-index.mjs';
import { AGENT_ADAPTER_NAMES, AGENT_RECIPE_INDEX, agentRecipes, writeCustomerAgentFiles } from './lib/rv-workspace-agent-files.mjs';
export { resolveTier, featureTier, deliverableFeatures, deliverableSourceExcludes } from './lib/rv-deliverable-features.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  cpSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

//! This module always executes out of the SOURCE repository — a staged workspace is a filtered
//! COPY, never the thing that gets imported. Its own location is therefore the one reliable
//! handle on the checkout that still has a `.git`, which is what runBuild() needs to read the
//! build metadata the staged tree can no longer answer for.
const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Neutral FS/glob helpers. They live in their own module so `_rv-guards.mjs`
// can use them without importing this file back (plan-700 §2.9); there is
// exactly one definition of each, here or there, never both.
import { assertNotLink, copyTree, fixedPrefix, globRegex, isWithin, patternsOverlap, readJson, toPosix, walk } from './_rv-fs-utils.mjs';
// plan-778 F15: trimmed library projects beside every delivered project (one step, every channel).
import { assertProjectDistributable, trimProjectLibraries } from './lib/rv-library-trim.mjs';
import { copyLibraryIntoCore } from './lib/rv-app-library-curation.mjs';
import { createTrustedLibraryCodeStaging } from './lib/rv-trusted-library-code.mjs';
import { compressStagedGlbs, reportPublishDraco } from './lib/rv-publish-draco.mjs';
import { documentCompressionProvenance } from './_rv-provenance.mjs';
// plan-2574 Phase 4: the CycloneDX SBOMs of every customer workspace, from the STAGED lockfiles.
import { WORKSPACE_SBOM_FILES, writeWorkspaceSboms } from './generate-sbom.mjs';
// Secret patterns, denylists and size limits have exactly one definition, in
// _rv-guards.mjs (plan-700 §2.9 / B10). Do not reintroduce a local array here —
// tests/rv-guards.node.test.ts fails the build if one appears.
import {
  CONNECT_LICENSE_KEY_PATTERN,
  MAX_DELIVERY_FILE_BYTES,
  SECRET_SCAN_EXTENSIONS,
  isSecretPath,
  projectIgnoreReason,
  readProjectIgnoreRules,
  secretContentViolation,
} from './_rv-guards.mjs';
// The customer register (plan-434 §2.1) is the primary source for everything the
// four `*DeliveryConfig*` functions below answer; `delivery/*.json` is the
// deprecated fallback. Cycle note: `_rv-customers.mjs` imports `resolveTier` and
// `loadTierManifest` from this file — see the header there.
import {
  DEFAULT_HUB_URL,
  SHARED_ORG,
  SHARED_REPO,
  customerRegistryPath,
  customerRemoteUrl,
  isSelfHostedBase,
  isSharedForgejo,
  listCustomers,
  loadCustomer,
  resolveCustomerForProject,
  resolveCustomerSecrets,
} from './_rv-customers.mjs';
// The one filesystem comparison, shared with pull-customer-project.mjs. The
// delivery side needs it for the `--projects` preview (plan-738 §2.5), which has
// to run BEFORE anything is deleted — see previewProjectReplace below.
import { diffSize, diffTrees, printDiff } from './_tree-diff.mjs';

export const DELIVERY_TIERS = Object.freeze(['core', 'commercial', 'restricted', 'internal']);
// A STRICT allowlist: assertKnownKeys throws on anything not named here, so the
// two multi-project fields had to be added in the same change that introduced
// them — otherwise the very first converted config fails to load (§2.10 / I1).
//
// `project` stays the DISPLAY name ("Acme 3D HMI") and is deliberately not
// re-interpreted as a key; `customer` is the new repository-level identity and
// `projects[]` the list of project folders that repository carries.
const DELIVERY_CONFIG_KEYS = new Set([
  // `kind` mirrors the register's relationship kind (`development` | `standard`).
  // It is carried, never decided here: the pipeline branches on `projects.length`
  // — a delivery with no project folders is projectless whatever it is called —
  // and `kind` only says out loud WHY the list is empty (plan-434 Phase 4).
  'project', 'customer', 'projects', 'kind',
  // True when this delivery goes into the ONE repository all shared standard
  // customers receive (plan-434 §2.7). It is the reason a generated file may
  // NOT carry anything customer-specific — first of all the licence key, which
  // would otherwise be readable by every other team in that repository.
  'sharedRepo', 'extensions',
  'tier', 'restrictedFeatures', 'remote', 'mirror', 'connectChannel', 'connectLicenseKey', 'compress',
  // The diagnosis credentials, alongside connectLicenseKey and for the same reason: a delivery must
  // be reproducible from the config alone. They used to live only in the operator's environment, so
  // a delivery from a machine that had never run one failed at the RAG step with nothing on disk
  // saying where to get them — and the values were recoverable only by cloning the customer's own
  // repository back, since bundle-rag embeds them into the delivered project-config.json anyway.
  'requestyApiKey', 'requestyBaseUrl',
]);
// internalBody / sync / after: the private-index special forms (plan-2674 D9, scripts/lib/feature-index.mjs).
const REGISTRATION_KEYS = new Set(['adapter', 'requires', 'status', 'activation', 'sources', 'docs', 'internalBody', 'sync', 'after']);
// When a feature's code is loaded (plan-652). Absent means `['startup']` — today's eager
// registration. The prefixes name the trigger kinds the runtime FeatureLoader knows; anything
// else is a manifest typo and must stop the delivery, not silently load at startup.
const ACTIVATION_PATTERN = /^(startup|intent|idle|(mode|component|command):[A-Za-z0-9._-]+)$/;
// Maturity of a delivered feature, independent of its tier. A feature can be fully entitled
// and still be young; `beta` says so to the customer without withholding it. Absent means
// `stable`, so every existing registration keeps its meaning unchanged.
const REGISTRATION_STATUSES = Object.freeze(['stable', 'beta', 'development']);
// The `.gitattributes` written into every customer workspace. Each line must name a path that
// something actually STAGES there — a rule for a path nobody writes is not harmless, it is a
// silent absence of LFS.
//
// That is exactly what happened until plan-739 (F12): the library line read
// `realvirtual-web/public/models/library/**/*.glb`, one segment too many. `copyLibraryIntoCore()`
// stages the bundled library to `<workspace>/realvirtual-web/public/library/<category>/`
// (`LIBRARY_ROOT = 'library'`, beside `models/`, never inside it), so no filter matched and
// 17 GLB files — 68,217,972 bytes measured 2026-09-07 — went into every customer repository as
// raw blobs, in the history, forever.
//
// The two `public/models/` lines are gone with it: `deliveredPublicModels()` returns an EMPTY set
// in both of its branches, so nothing is ever staged under `realvirtual-web/public/models/`. The
// demo travels as `projects/demo-realvirtual/` and is covered by the `projects/**` line.
//
// The core rule is deliberately the WHOLE core tree, not `public/library/`, because enumerating
// the places that happen to hold a GLB today is precisely the mistake above. Measured against a
// real `hs-example` staging on 2026-09-07, a library-only rule still left seven core GLBs as
// raw blobs — `public/embed/vignettes/` and the six `schema/v1/conformance/` fixtures, 1,854,588
// bytes — none of which anybody had thought to name.
//
// tests/customer-workspace.node.test.ts asserts the invariant behind this list rather than the
// list itself: every staged `*.glb` outside `projects/` is covered by one of these patterns.
const GENERATED_GIT_ATTRIBUTES = [
  'connect/rag.zip filter=lfs diff=lfs merge=lfs -text',
  'projects/**/*.glb filter=lfs diff=lfs merge=lfs -text',
  'realvirtual-web/**/*.glb filter=lfs diff=lfs merge=lfs -text',
  ...['glb', 'wasm', 'hdr', 'exr', 'ktx2', 'bin', 'splat', 'ply', 'zip', 'mp4', 'webm']
    .map((extension) => `realvirtual-web-dist/**/*.${extension} filter=lfs diff=lfs merge=lfs -text`),
  ...['js', 'css', 'html', 'json']
    .map((extension) => `realvirtual-web-dist/**/*.${extension} -filter diff merge text`),
];
//! Node.js major version the workspace is delivered for. Single source for `.nvmrc`,
//! the start-script preflight, and the README prerequisites.
const REQUIRED_NODE_MAJOR = 22;
const CORE_FILES = [
  'release-gates.json',
  'vite.embed-pro.workspace.config.ts',
  'index.html', 'package.json', 'package-lock.json', 'tsconfig.json', 'vite.config.ts',
  'vitest.config.ts', 'vitest.node.config.ts', 'LICENSE', 'NOTICE.md', 'CONTENT-LICENSE.md', 'CONTENT-MANIFEST.md',
  'README.md', 'webviewer.mcp.md',
];
const ALWAYS_DELIVERED_DOCS = [
  'doc-webviewer.md', 'doc-extending-webviewer.md', 'doc-scripting.md', 'doc-behaviors.md',
  'doc-behavior-modelling.md', 'doc-events-and-hooks.md', 'doc-signal-architecture.md',
  'doc-webviewer-interface.md', 'doc-document-linking.md', 'doc-web-debugging.md',
  'doc-ai-integration.md', 'doc-unity-to-web.md', 'doc-lifecycle.md', 'doc-persistence.md',
  // Referenced from doc-signal-architecture.md and doc-unity-to-web.md, both of which ship:
  // leaving it out turns those into broken links and strands the customer exactly when a
  // reference resolves to nothing (plan-381).
  'doc-node-paths.md',
  // Linked from doc-node-paths.md, doc-scripting.md and doc-webviewer.md, all of which ship (plan-2059).
  'doc-des-snapshot.md',
  // Linked from doc-persistence.md and doc-path-fleet-control.md, both of which ship (plan-2061).
  'doc-des-randomness.md',
  'doc-des-scripting.md',
  // Same case: doc-extending-webviewer.md tells the reader to consult it BEFORE gating a slot by
  // mode, so omitting it strands them at exactly the moment they were sent looking.
  'doc-ui-visibility.md',
  // Same case again: README.md is a CORE_FILE and therefore always delivered, and it links here
  // from the documentation index.
  'doc-signal-connection-logic.md',
  // And again: doc-webviewer.md sends the reader here for the path/AGV task primitive (plan-921),
  // so leaving it out breaks that link and fails the delivery link check. The feature is core —
  // rv-path.ts lives in src/core/engine and `Path` is a normative component in rv-odt.json — so
  // it ships unconditionally rather than behind an entitlement.
  'doc-path-fleet-control.md',
  // And again: doc-extending-webviewer.md sends plugin authors here for objects moved by an
  // external simulation; the entity stream and pool are core (src/core/engine).
  'doc-entity-stream.md',
  // Experiment manager documentation ships from the private repository with its commercial module.
  'doc-getting-started.md', 'doc-projects.md', 'doc-project-plugin-example.md',
  // plan-604: the publish guide. Until now a delivered workspace had NO deployment
  // documentation at all — doc-deploy.md is realvirtual's own pipeline and stays
  // internal, so every link to it was degraded and the customer was left with a
  // `deploy` script in package.json and nothing that said what to do with it.
  'doc-publishing.md',
  'doc-embedding.md', 'doc-migration.md',
  // Unconditional since plan-739. Both used to sit in CONDITIONAL_DELIVERED_DOCS behind the
  // `layout-planner` / `multiuser` entitlements, which gated the DOCUMENT while the code shipped
  // to everyone anyway: the layout planner is statically imported by src/main.ts (see
  // copyLibraryIntoCore in rv-app-library-curation) and the multiuser connection modes live in src/core/hmi. Gating a
  // guide to code every customer receives only produced customers who could not read about what
  // they had.
  'doc-layout-planner.md',
  'doc-multiuser-system.md',
];
// Documents delivered only when the customer holds the matching tier entitlement.
//
// EMPTY since plan-739, and deliberately kept as a mechanism rather than deleted: its two former
// entries (doc-layout-planner.md / doc-multiuser-system.md) moved to ALWAYS_DELIVERED_DOCS
// because the code they document ships to every customer regardless. The gate itself is still
// wired — `selectedDocumentation` reads this map, and `curateCoreMarkdownLinks` degrades links to
// its members — so the next genuinely entitlement-bound guide is one line of work, not a rebuild.
export const CONDITIONAL_DELIVERED_DOCS = new Map([]);
// DESIGN.md and PRODUCT.md used to be delivered from here. They now live in the private sibling
// (brand and strategy are not published on the public mirror), so this tree cannot deliver them;
// the code itself — src/core/hmi/theme.ts and signal-colors.ts — is the authority a customer has.
const NEVER_DELIVERED_DOCS = new Set([
  'doc-deploy.md', 'doc-plc-programming.md', 'contract-bake-picking.md', 'PRODUCT.md',
]);
const DELIVERY_DOC_LINK_REDIRECTS = new Map([
  ['src/plugins/sim-controller/DESExperimentsPanel.tsx', 'src/plugins/sim-controller/DESExperimentMatrixPanel.tsx'],
]);
const NON_DELIVERED_DOC_LINK_PREFIXES = [
  'tests/', 'e2e/', 'scripts/', 'mcp-bridge/', '.claude/', '.github/', 'public/models/', 'public/scenes/',
];
// A link into a SIBLING CHECKOUT: `../realvirtual-Connect~/doc-connect.md` and friends. The `~`
// suffix marks a Unity-hidden sibling folder in the Assets tree; no such folder is ever staged.
//
// This predicate exists because `isWithin()` is structurally blind to that case
// (plan-739 section 2.4). `curateCoreMarkdownLinks` runs with `workspaceRoot = destinationRoot`
// and the document sitting in `destinationRoot/realvirtual-web`, so
// `resolve(destinationRoot/realvirtual-web, '../realvirtual-Connect~/doc-connect.md')` lands on
// `destinationRoot/realvirtual-Connect~/doc-connect.md` — INSIDE the workspace root by
// `isWithin()`, even though that folder is never created. No other predicate fired either, so the
// link survived curation and `assertNoBrokenDocLinks` then failed its real `existsSync` check and
// took every delivery channel down with it.
//
// KNOWN LIMITATION, accepted: the pattern anchors exactly ONE `../` hop. A sibling link written
// with two or more hops from a more deeply nested document would still reach
// `assertNoBrokenDocLinks` and throw hard. No such link exists today; the real-doc staging test in
// tests/customer-workspace.node.test.ts catches the first commit that introduces one.
const SIBLING_CHECKOUT_LINK = /^\.\.\/[^/]+~\//;
// Delivered content from the core `public/models/` tree, relative to `public/`. The rest of
// that tree stays internal: test GLBs, CAD import scratch files and work-in-progress library
// assets are only partially tracked by Git and can hold other customers' geometry, so the
// allowlists below are intersected with the Git index (see deliveredPublicModels) instead of
// being copied from disk.
// The DemoRealvirtual content is ONE FOLDER since plan-737: `public/demo-realvirtual/`,
// carrying its own `project.json` and every document that manifest declares. It is
// delivered whole, as a PROJECT (`projects/demo-realvirtual/`), by
// {@link copyDemoRealvirtualFolder} — not file by file into the deploy root.
//
// `DELIVERED_DEMO_MODEL_FILES` is therefore GONE, and with it the whole
// reference-model mechanic (`REFERENCE_MODEL_*`, `referenceModelDocument()`, the
// "reference model is missing" guard). That construction existed to give a
// projectless customer *something* to open once the build-time glob was removed
// (plan-735): a single loose GLB at the deploy root plus a generated manifest row
// pointing at it. A whole, real, editable demo project is a strictly better answer
// to the same question, so the stand-in goes rather than being maintained beside it.
const DEMO_PROJECT_FOLDER = 'demo-realvirtual';
// App-library publication selection lives in rv-app-library-curation (customer
// categories plus the separately approved demo rows).
const LIBRARY_ROOT = 'library';
// plan-778: the realvirtual library as a project — the file the viewer's built-in location reads.
// (Its catalog.json is gone with plan-778 Phase 4; the project manifest is the one curated file.)
const LIBRARY_PROJECT = `${LIBRARY_ROOT}/project.json`;
const CORE_SCRIPT_FILES = [
  // plan-604: the delivered publish path. `publish-project.mjs` is the CLI a customer or
  // partner runs to put his own project on his own Bunny zone; the rest is its transitive
  // closure. It deliberately does NOT include `bunny-deploy.mjs`: that module carries the
  // customer register, the demo allowlist, the publish lock and the smoke runner, i.e. the
  // operation of web.realvirtual.io, which is none of a customer's business. The staged-
  // scripts test in tests/bunny-deploy.node.test.ts walks these imports and fails on a gap.
  'publish-project.mjs', 'publish-project.d.mts',
  'lib/rv-publish-audience.mjs', 'lib/rv-publish-audience.d.mts',
  'lib/rv-unpublish.mjs', 'lib/rv-unpublish.d.mts',
  '_bunny-lib.mjs', '_bunny-lib.d.mts',
  'lib/deploy-probe-http.mjs', 'lib/deploy-probe-http.d.mts',
  'lib/deploy-document-integrity.mjs', 'lib/deploy-document-integrity.d.mts',
  '_rv-manifest.mjs', '_rv-manifest.d.mts',
  '_rv-guards.mjs', '_rv-guards.d.mts',
  '_rv-fs-utils.mjs',
  'rv-sign-glb.mjs', 'rv-sign-glb.d.mts',
  'lib/rv-crypto.mjs', 'lib/rv-hosted-encryption.mjs',
  'lib/rv-dotenv.mjs', 'lib/rv-dotenv.d.mts',
  'lib/deploy-env.mjs', 'lib/deploy-env.d.mts',
  'lib/rv-glb.mjs', 'lib/rv-glb.d.mts',
  'lib/rv-trusted-library-code.mjs', 'lib/rv-trusted-library-code.d.mts',
  'lib/rv-publish-draco.mjs', 'lib/rv-publish-draco.d.mts',
  'compress-glb.mjs', 'compress-glb.d.mts',
  'lib/rv-schema-value-check.mjs',
  'lib/rv-project-json.mjs', 'lib/rv-project-json.d.mts',
  '_rv-provenance.mjs', '_rv-provenance.d.mts',
  'lib/rv-hash.d.mts',
  // plan-778 F15: `_bunny-lib.mjs` ships a project's library projects trimmed (its core is
  // `src/core/project/rv-library-trim-core.mjs`, delivered with src/).
  'lib/rv-library-trim.mjs', 'lib/rv-library-trim.d.mts',
  'compile-project-scripts.mjs', 'compile-project-scripts.d.mts',
  'vite-plugin-bundled-documents.mjs', 'vite-plugin-bundled-documents.d.mts',
  // imported by vite-plugin-bundled-documents.mjs (project plugin metadata for production builds).
  '_rv-plugin-source-meta.mjs', '_rv-plugin-source-meta.d.mts',
  'vite-plugin-project-scripts.mjs', 'vite-plugin-project-scripts.d.mts',
  'install-private-dependencies.mjs', 'patch-occt-memory.mjs',
  'build-local-library-catalog.mjs', 'inject-ga-settings.mjs',
  // vite.config.ts imports this at config-load time — the staged build fails without it.
  '_rv-private-assets.mjs', '_rv-private-assets.d.mts',
  // vite.config.ts imports this at config-load time too (plan-553 F8: the cinematic loose assets).
  '_rv-cinematic-assets.mjs', '_rv-cinematic-assets.d.mts',
  // vite.config.ts imports this at config-load time too (plan-637 Phase 6: the Isaac Sim
  // extension download). Without `integrations/omniverse-kit` in the staged tree it only
  // defines __RV_LIVESYNC_EXT__ = null.
  '_rv-livesync-extension.mjs', '_rv-livesync-extension.d.mts',
  // build-local-library-catalog.mjs imports this (plan-508). Every helper a staged script
  // reaches by a relative import must be listed here — tests/bunny-deploy.node.test.ts
  // walks those imports and fails on a missing one before a deploy does.
  'lib/rv-hash.mjs',
  'lib/rv-audience.mjs', 'lib/rv-audience.d.mts',
  'lib/rv-deliverable-features.mjs', 'lib/rv-deliverable-features.d.mts',
  'gen-release-gates.mjs', 'gen-release-gates.d.mts',
  'lib/rv-release-gates.mjs', 'lib/rv-release-gates.d.mts',
  'dev-internal.mjs',
  // vite.config.ts imports this at config-load time (plan-508) — the staged vite build
  // fails with "Could not resolve ./scripts/lib/rv-fs.mjs" without it.
  'lib/rv-fs.mjs',
  // The third-party notices plugin and its core (plan-544): vite.config.ts and
  // vite.embed.config.ts import the plugin at config-load time, and every staged build —
  // Bunny, customer workspace, CONNECT webui — emits THIRD-PARTY-NOTICES.txt through it.
  'embed-pro-config.mjs', '_rv-publishable-source.mjs',
  'vite-plugin-third-party-notices.mjs', 'vite-plugin-third-party-notices.d.mts',
  'lib/rv-third-party-notices.mjs', 'lib/rv-third-party-notices.d.mts',
  'lib/rv-wasm-notices.mjs', 'lib/rv-wasm-notices.d.mts',
  // vite.config.ts imports this at config-load time (plan-679 Phase 9: the AGPL notice per build
  // stage). Every staged build — customer workspace, Bunny, hosted — runs it. No relative imports.
  'lib/rv-agpl-attribution.mjs', 'lib/rv-agpl-attribution.d.mts',
  // vite.config.ts and vitest.node.config.ts import testLockProgressPlugin() at config-load
  // time — the staged build fails without it. A no-op outside vitest; no relative imports.
  'test-progress-reporter.mjs', 'test-progress-reporter.d.mts',
  // vite.config.ts imports this at config-load time (plan-646 Phase 2: dist/features.json).
  'vite-plugin-features-json.mjs', 'vite-plugin-features-json.d.mts',
  // vite.config.ts imports this at config-load time (plan-615 F4: the dev-server-only
  // `POST /__api/dev/golden` of the dev toolbar). No relative imports.
  'lib/rv-dev-golden.mjs', 'lib/rv-dev-golden.d.mts',
  // vite.config.ts imports this at config-load time (plan-2329: where the customer extension
  // folder behind `@rv-ext` lives, or the stub). No relative imports.
  'lib/rv-extension-delivery.mjs', 'lib/rv-extensions-root.mjs', 'lib/rv-extensions-root.d.mts',
  // vite.config.ts imports this at config-load time (plan-652: dist/feature-chunks.json).
  // No relative imports.
  'gen-feature-chunks.mjs', 'gen-feature-chunks.d.mts',
  // `npm run gen:odt-split` (package.json ships): regenerates schema/v1/rv-odt.{structure,descriptions}.json. No relative imports.
  'gen-odt-split.mjs', 'gen-odt-split.d.mts',
];
//! Generated build inputs copied as-is when present (plan-646 F3b): the staged tree never
//! regenerates them, its manifest is the reduced one. Only the --demo staging carries them
//! (`includeGeneratedFiles`), the one path that regenerates them first; elsewhere they may be stale.
export const CORE_GENERATED_FILES = ['generated/features.json'];
// Directories outside src/ and public/ that staged source imports (schema/v1/rv-odt.json
// via src/core/engine/rv-component-registry.ts) — the build fails without them.
// The MCP help guides used to be listed here too; they now live under
// src/plugins/mcp-bridge/help/ and travel with src/ like any other source file.
// `third-party` holds the licence policy, the manual component list and the canonical licence
// texts the notices plugin reads at build time (plan-544) — the staged build needs them.
const CORE_DIRS = ['schema', 'examples', 'third-party'];
// The Isaac Sim extension (plan-637 Phase 6): build input of `scripts/_rv-livesync-extension.mjs`,
// which packs it into `dist/downloads/realvirtual-livesync-<version>.zip` and defines
// __RV_LIVESYNC_EXT__ — without it a staged build has no download. Staged without its pytest
// suite and Python bytecode (none of which reaches the zip either).
const LIVESYNC_KIT_DIR = 'integrations/omniverse-kit';
//! True for the parts of the Kit integration a staged build needs (no tests/, no bytecode).
function livesyncStagingFilter(rel, entry) {
  if (rel === 'tests' || rel.startsWith('tests/')) return false;
  if (entry?.isDirectory() && (entry.name === '__pycache__' || entry.name === '.pytest_cache')) return false;
  return !/\.py[co]$/.test(rel);
}
// The customer's own licence-policy file (plan-544 F3). Never shipped by us — a dev checkout that
// happens to carry one must not leak it into a delivery — and never overwritten by a delivery
// (applySnapshot keeps the customer's copy).
const CUSTOMER_POLICY_FILE = 'third-party/license-policy.customer.json';
// Recipes authored as real Markdown in the core repo's `recipes/` and copied verbatim into the
// workspace, rather than generated as template literals below. Used for runbooks that are long,
// code-block-heavy and identical for every customer, and that double as the canonical source for
// the internal agent definitions — one text, no drift, no backtick escaping.
const STATIC_CORE_RECIPES = ['kinematize-cad-import.md'];
// Public no-op stubs for `@rv-private/*` modules; used as per-file fallback when a
// delivery tier excludes the real private module (see stagePrivateStubFallbacks).
const PRIVATE_STUB_ROOT = 'src/private-stubs';
// The AGPL-core capabilities included in every delivery, independent of tier or project, are
// the `edition: "community"` rows of the public feature catalog (plan-646). The catalog is the
// SSOT for the "Core (AGPL)" block in the generated FEATURES.md and README, for the editions
// block of the public README and for `generated/features.json`; it replaced the hand-kept
// `CORE_FEATURES` list that used to live here.
//
// The layout planner is a community row: `src/plugins/layout-planner/` sits in the AGPL core
// and is statically imported by `src/main.ts` — see rv-app-library-curation — so every
// customer receives it. Its tier registration only ever gated its DOCUMENT.
//
// The ASSET EDITOR is deliberately NOT a community row. It ships from the core tree today,
// but it is a commercial feature as of that decision and its future versions move into the
// private repository — so promising it as part of the AGPL core would be a promise the next
// release does not keep. It is the commercial catalog row `editor` (id `asset-editor`).
//
// The catalog is read from THIS checkout (SOURCE_ROOT), never from a staging root; only explicit source
// roots (plan-2588, `featureCatalogPath`) name the catalog of the delivered core instead.
export const FEATURE_CATALOG_FILE = 'features.catalog.json';
const CATALOG_GROUPS = new Set(['visualize', 'simulate', 'build', 'connect', 'interfaces', 'integrate']);
const CATALOG_GROUP_KEYS = new Set(['id', 'label', 'note']);
const CATALOG_ROW_KEYS = new Set(['id', 'label', 'group', 'summary', 'edition', 'status', 'ids', 'docs', 'demo', 'public', 'cells']);
// A `cells` row states its three column texts itself (e.g. the CONNECT interfaces, licensed by
// signal count rather than by edition). It is no WEB edition claim: no `edition`, no `ids`.
const CATALOG_CELL_KEYS = ['community', 'commercial', 'demo'];
const CATALOG_KEY_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
const catalogCache = new Map();

//! Loads and schema-validates the public feature catalog (plan-646 §2.3). It checks only
//! what the catalog can know on its own; the manifest-dependent rules (tier of every id,
//! coverage of every commercial registration, demo documents) are checked by
//! scripts/gen-features-json.mjs. Throws with a message naming the offending row.
export function loadFeatureCatalog(catalogPath = join(SOURCE_ROOT, FEATURE_CATALOG_FILE)) {
  const absolute = resolve(catalogPath);
  if (catalogCache.has(absolute)) return catalogCache.get(absolute);
  const catalog = validateFeatureCatalog(readJson(absolute, FEATURE_CATALOG_FILE));
  catalogCache.set(absolute, catalog);
  return catalog;
}

//! Validates an already parsed catalog object and returns it.
export function validateFeatureCatalog(catalog) {
  const fail = (message) => { throw new Error(`${FEATURE_CATALOG_FILE}: ${message}`); };
  assertObject(catalog, FEATURE_CATALOG_FILE);
  assertKnownKeys(catalog, new Set(['$comment', 'version', 'editions', 'groups', 'rows']), FEATURE_CATALOG_FILE);
  if (catalog.version !== 1) fail('version must be 1.');
  assertObject(catalog.editions, `${FEATURE_CATALOG_FILE} editions`);
  assertKnownKeys(catalog.editions, new Set(['community', 'commercial', 'demo']), `${FEATURE_CATALOG_FILE} editions`);
  for (const key of ['community', 'commercial', 'demo']) {
    if (typeof catalog.editions[key] !== 'string' || !catalog.editions[key]) fail(`editions.${key} must be a non-empty string.`);
  }
  if (!Array.isArray(catalog.groups) || !catalog.groups.length) fail('groups must be a non-empty array.');
  const groupIds = new Set();
  for (const group of catalog.groups) {
    if (!CATALOG_GROUPS.has(group?.id)) fail(`unknown group "${group?.id}".`);
    assertKnownKeys(group, CATALOG_GROUP_KEYS, `${FEATURE_CATALOG_FILE} group "${group.id}"`);
    if (groupIds.has(group.id)) fail(`group "${group.id}" is declared twice.`);
    if (typeof group.label !== 'string' || !group.label) fail(`group "${group.id}" needs a label.`);
    if (group.note !== undefined && (typeof group.note !== 'string' || !group.note.trim())) {
      fail(`group "${group.id}": note must be a non-empty string.`);
    }
    groupIds.add(group.id);
  }
  if (!Array.isArray(catalog.rows) || !catalog.rows.length) fail('rows must be a non-empty array.');
  const rowIds = new Set();
  const registrationIds = new Set();
  for (const row of catalog.rows) {
    const where = `row "${row?.id}"`;
    assertObject(row, `${FEATURE_CATALOG_FILE} ${where}`);
    assertKnownKeys(row, CATALOG_ROW_KEYS, `${FEATURE_CATALOG_FILE} ${where}`);
    if (!CATALOG_KEY_PATTERN.test(row.id ?? '')) fail(`${where}: id must match ${CATALOG_KEY_PATTERN}.`);
    if (rowIds.has(row.id)) fail(`${where} is declared twice.`);
    rowIds.add(row.id);
    for (const key of ['label', 'summary']) {
      if (typeof row[key] !== 'string' || !row[key].trim()) fail(`${where}: ${key} must be a non-empty string.`);
    }
    if (!groupIds.has(row.group)) fail(`${where}: group "${row.group}" is not declared in groups.`);
    if (row.public !== undefined && typeof row.public !== 'boolean') fail(`${where}: public must be a boolean.`);
    if (row.edition !== undefined && row.edition !== 'community') {
      // A commercial edition is DERIVED from the manifest, never stated here (plan-646 F1):
      // the catalog must not become a second tier truth.
      fail(`${where}: edition may only be "community"; a commercial row is derived from its ids.`);
    }
    if (row.cells !== undefined) {
      assertObject(row.cells, `${FEATURE_CATALOG_FILE} ${where}.cells`);
      assertKnownKeys(row.cells, new Set(CATALOG_CELL_KEYS), `${FEATURE_CATALOG_FILE} ${where}.cells`);
      for (const key of CATALOG_CELL_KEYS) {
        if (typeof row.cells[key] !== 'string' || !row.cells[key].trim()) fail(`${where}: cells.${key} must be a non-empty string.`);
      }
      // The cell texts ARE the row's statement; an edition, a manifest id, a status or a demo
      // link next to them would be a second, contradicting one.
      for (const key of ['edition', 'ids', 'status', 'demo']) {
        if (row[key] !== undefined) fail(`${where}: a cells row carries no ${key}.`);
      }
    } else if (row.edition === 'community') {
      if (row.ids !== undefined) fail(`${where}: a community row carries no manifest ids.`);
      if (row.public === false) fail(`${where}: a community row cannot be hidden.`);
      if (row.status !== undefined && row.status !== 'beta') fail(`${where}: status may only be "beta".`);
    } else {
      if (row.status !== undefined) fail(`${where}: the status of a commercial row comes from the manifest, not the catalog.`);
      if (!Array.isArray(row.ids) || !row.ids.length) fail(`${where}: a commercial row needs a non-empty ids array.`);
      for (const id of row.ids) {
        if (typeof id !== 'string' || !CATALOG_KEY_PATTERN.test(id)) fail(`${where}: invalid manifest id "${id}".`);
        if (registrationIds.has(id)) fail(`manifest id "${id}" is assigned to more than one row.`);
        registrationIds.add(id);
      }
    }
    if (row.docs !== undefined && (typeof row.docs !== 'string' || !/^[a-z0-9][a-z0-9/-]*\/(#[a-z0-9-]+)?$/.test(row.docs))) {
      fail(`${where}: docs must be a relative path under /doc/web/ ending in "/", optionally with an anchor (e.g. "components/physics/", "connect/interfaces/protocols/#siemens-s7").`);
    }
    if (row.demo !== undefined) {
      assertObject(row.demo, `${FEATURE_CATALOG_FILE} ${where}.demo`);
      assertKnownKeys(row.demo, new Set(['doc', 'mode']), `${FEATURE_CATALOG_FILE} ${where}.demo`);
      if (typeof row.demo.doc !== 'string' || !row.demo.doc) fail(`${where}: demo.doc must be a document id.`);
      if (row.demo.mode !== undefined && (typeof row.demo.mode !== 'string' || !/^[a-z]+$/.test(row.demo.mode))) {
        fail(`${where}: demo.mode must be a lower-case mode name.`);
      }
    }
  }
  return catalog;
}

//! The community rows of the catalog, in catalog order, as the "Core (AGPL)" list.
export function coreCapabilities(catalog = loadFeatureCatalog()) {
  return catalog.rows
    .filter((row) => row.edition === 'community')
    .map((row) => (row.status === 'beta' ? `${row.label} (Beta)` : row.label));
}

//! Short prose form of the community rows for a running sentence: the parenthesised detail
//! is dropped and an ordinary capitalised first word is lower-cased ("Collision detection" →
//! "collision detection"), while names such as "WebXR", "USD" or "3D" keep their spelling.
export function coreCapabilityProse(catalog = loadFeatureCatalog()) {
  const names = catalog.rows
    .filter((row) => row.edition === 'community')
    .map((row) => {
      const short = row.label.replace(/\s*\(.*\)\s*$/, '');
      const [first, ...rest] = short.split(' ');
      return [/^[A-Z][a-z]+$/.test(first) ? first.toLowerCase() : first, ...rest].join(' ');
    });
  return names.length > 1 ? `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}` : names.join('');
}

//! Catalog label per manifest registration id (`step-import` → "CAD import (…)").
export function catalogLabelsByRegistration(catalog = loadFeatureCatalog()) {
  const labels = new Map();
  for (const row of catalog.rows) for (const id of row.ids ?? []) labels.set(id, row.label);
  return labels;
}

// The neutral identity of the ONE shared commercial repository (plan-434 §2.7).
//
// Every standard customer reads that repository, so NOTHING generated into it may name
// the customer whose delivery run happened to produce the push. Until this existed, the
// README title, the clone-folder suggestion and the feature-matrix column head all carried
// the display name and slug of whoever triggered the run — which is how "Example
// University" and `D:\git\hs-example` reached a repository shared by everybody.
//
// `SHARED_REPO` is the repository name itself, so the suggested folder matches what a
// `git clone` produces instead of inventing a second name for the same thing.
const SHARED_DISPLAY_NAME = 'realvirtual Commercial';
// A FUNCTION, not a const: `SHARED_REPO` comes from `_rv-customers.mjs`, which imports this
// module back (the deliberate cycle documented there). Reading an imported binding at module
// EVALUATION time is the one thing that cycle cannot survive — whichever of the two modules is
// entered first, the other one is still initialising, and `const X = SHARED_REPO` then throws
// "Cannot access 'SHARED_REPO' before initialization". It did: every CLI whose first import was
// `_rv-customers.mjs` (`rv-customers.mjs list|doctor|forgejo-sync`) died on this line before
// printing anything. Inside a function body the read happens after both modules are evaluated,
// which is what the cycle's contract has always required.
const sharedCloneFolder = () => SHARED_REPO;

//! The name a delivery may be called BY in generated, delivered text. It is the customer's
//! display name in their own repository, and the neutral product name in the shared one.
function deliveryDisplayName(delivery) {
  // `delivery?.project`, not `delivery.project`: `writeGeneratedDeliveryManifest()`
  // reaches this with a null delivery (a staging run with no delivery profile at
  // all, e.g. the documentation-tree test), where the manifest falls back to its
  // own neutral name.
  return delivery?.sharedRepo === true ? SHARED_DISPLAY_NAME : delivery?.project;
}

function normalizeMarkdownTarget(rawTarget) {
  let target = rawTarget.trim();
  if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim();
  else target = target.match(/^(\S+?)(?:\s+["'(].*)?$/)?.[1] ?? target;
  if (!target || target.startsWith('#') || target.startsWith('/') || target.startsWith('//')
      || /^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  target = target.split('#', 1)[0].split('?', 1)[0];
  try { target = decodeURIComponent(target); } catch { /* Guard the literal path below. */ }
  return target || null;
}

function mapMarkdownFencedProse(text, transform) {
  return text.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g).map((block, blockIndex) => {
    return blockIndex % 2 === 1 ? block : transform(block);
  }).join('');
}

function mapMarkdownProse(text, transform) {
  return mapMarkdownFencedProse(text, block => block.split(/(`+[^`\n]*`+)/g)
      .map((part, inlineIndex) => inlineIndex % 2 === 1 ? part : transform(part))
      .join(''));
}

function markdownLinks(text) {
  const links = [];
  const prose = mapMarkdownProse(text, value => value)
    .replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '')
    .replace(/`+[^`\n]*`+/g, '');
  const inline = /(!?)\[([^\]]*)\]\((<[^>\n]+>|[^)\n]+)\)/g;
  for (const match of prose.matchAll(inline)) {
    const target = normalizeMarkdownTarget(match[3]);
    if (target) links.push({ full: match[0], image: match[1] === '!', label: match[2], target });
  }
  const definitions = /^\s*\[[^\]]+\]:\s*(<[^>\n]+>|\S+)/gm;
  for (const match of prose.matchAll(definitions)) {
    const target = normalizeMarkdownTarget(match[1]);
    if (target) links.push({ full: match[0], image: false, label: '', target });
  }
  const html = /<(?:img|a)\b[^>]*(?:src|href)=["']([^"']+)["'][^>]*>/gi;
  for (const match of prose.matchAll(html)) {
    const target = normalizeMarkdownTarget(match[1]);
    if (target) links.push({ full: match[0], image: /^<img\b/i.test(match[0]), label: '', target });
  }
  return links;
}

function assertObject(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object.`);
  }
}

function assertKnownKeys(value, allowed, label) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`${label} contains unknown field "${key}".`);
  }
}

function assertSafeRelativePath(path, label) {
  if (typeof path !== 'string' || !path || isAbsolute(path) || path.includes('\\')) {
    throw new Error(`${label} must be a non-empty POSIX relative path.`);
  }
  const segments = path.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${label} contains an unsafe path segment: ${path}`);
  }
}

//! Loads and validates the private source tier manifest.
export function loadTierManifest(manifestPathOrPrivateRoot) {
  const manifestPath = manifestPathOrPrivateRoot.endsWith('.json')
    ? manifestPathOrPrivateRoot
    : join(manifestPathOrPrivateRoot, 'tier-manifest.json');
  const manifest = readJson(manifestPath, 'tier-manifest.json');
  assertObject(manifest, 'tier-manifest.json');
  assertKnownKeys(manifest, new Set(['defaults', 'rules', 'registrations']), 'tier-manifest.json');
  if (!DELIVERY_TIERS.includes(manifest.defaults)) {
    throw new Error(`tier-manifest defaults must be one of ${DELIVERY_TIERS.join(', ')}.`);
  }
  if (!Array.isArray(manifest.rules)) throw new Error('tier-manifest rules must be an array.');
  assertObject(manifest.registrations, 'tier-manifest registrations');

  const registrations = {};
  for (const [feature, registration] of Object.entries(manifest.registrations)) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(feature)) throw new Error(`Invalid feature key "${feature}".`);
    assertObject(registration, `registration ${feature}`);
    assertKnownKeys(registration, REGISTRATION_KEYS, `registration ${feature}`);
    assertSafeRelativePath(String(registration.adapter ?? '').replace(/^\.\//, ''), `${feature}.adapter`);
    const requires = registration.requires ?? [];
    if (!Array.isArray(requires) || requires.some((item) => typeof item !== 'string')) {
      throw new Error(`${feature}.requires must be an array of feature keys.`);
    }
    const status = registration.status ?? 'stable';
    if (!REGISTRATION_STATUSES.includes(status)) {
      throw new Error(`${feature}.status must be one of ${REGISTRATION_STATUSES.join(', ')}.`);
    }
    const activation = registration.activation ?? ['startup'];
    if (!Array.isArray(activation) || activation.length === 0
      || activation.some((item) => typeof item !== 'string' || !ACTIVATION_PATTERN.test(item))) {
      throw new Error(`${feature}.activation must be a non-empty array of triggers (startup, intent, idle, mode:<id>, component:<type>, command:<id>).`);
    }
    const sources = registration.sources === undefined ? [] : registration.sources;
    const docs = registration.docs === undefined ? [] : registration.docs;
    for (const [key, paths] of Object.entries({ sources, docs })) {
      if (!Array.isArray(paths)) throw new Error(`${feature}.${key} must be an array of relative paths.`);
      for (const path of paths) {
        assertSafeRelativePath(path, `${feature}.${key}`);
        if (key === 'docs' && /[*?]/.test(path)) throw new Error(`${feature}.docs must contain paths, not globs.`);
      }
    }
    if (status === 'development' && sources.length === 0) throw new Error(`${feature}: development requires non-empty sources.`);
    if (status === 'development' && activation.includes('startup')) throw new Error(`${feature}: development requires lazy activation without startup.`);
    // plan-2674 D9: special forms of the generated private indices. internalBody = the gated
    // internal body a commercial adapter receives in the private build (plc); sync = an internal
    // registration called without await (cad-live); after = registrations that must come first.
    if (registration.internalBody !== undefined) {
      if (typeof registration.internalBody !== 'string' || !registration.internalBody.startsWith('./')) throw new Error(`${feature}.internalBody must be a ./ module path.`);
      assertSafeRelativePath(registration.internalBody.replace(/^\.\//, ''), `${feature}.internalBody`);
    }
    if (registration.sync !== undefined && registration.sync !== true) throw new Error(`${feature}.sync must be true when present.`);
    const after = registration.after ?? [];
    if (!Array.isArray(after) || after.some((item) => typeof item !== 'string')) throw new Error(`${feature}.after must be an array of feature keys.`);
    registrations[feature] = {
      sources: [...sources], docs: [...docs], adapter: registration.adapter, requires: [...requires], status, activation: [...activation],
      ...(registration.internalBody !== undefined ? { internalBody: registration.internalBody } : {}),
      ...(registration.sync ? { sync: true } : {}),
      ...(after.length ? { after: [...after] } : {}),
    };
  }

  const rules = manifest.rules.map((rule, index) => {
    assertObject(rule, `tier rule ${index}`);
    assertKnownKeys(rule, new Set(['path', 'tier', 'feature']), `tier rule ${index}`);
    assertSafeRelativePath(rule.path, `tier rule ${index}.path`);
    if (!DELIVERY_TIERS.includes(rule.tier)) throw new Error(`Unknown tier "${rule.tier}".`);
    if (rule.feature && !registrations[rule.feature]) {
      throw new Error(`Tier rule references unknown feature "${rule.feature}".`);
    }
    return { ...rule, matcher: globRegex(rule.path) };
  });
  for (let i = 0; i < rules.length; i++) {
    for (let j = i + 1; j < rules.length; j++) {
      if (patternsOverlap(rules[i].path, rules[j].path)) {
        throw new Error(`Overlapping tier rules are ambiguous: ${rules[i].path} and ${rules[j].path}.`);
      }
    }
  }
  const order = Object.keys(registrations);
  for (const [feature, registration] of Object.entries(registrations)) {
    for (const dependency of registration.requires) {
      if (!registrations[dependency]) throw new Error(`${feature} requires unknown feature ${dependency}.`);
    }
    for (const before of registration.after ?? []) {
      if (!registrations[before]) throw new Error(`${feature}.after names unknown feature ${before}.`);
      if (order.indexOf(before) > order.indexOf(feature)) throw new Error(`${feature} must follow ${before} in the registrations (after).`);
    }
  }
  const visiting = new Set();
  const visited = new Set();
  function visit(feature) {
    if (visiting.has(feature)) throw new Error(`Feature dependency cycle at ${feature}.`);
    if (visited.has(feature)) return;
    visiting.add(feature);
    for (const dependency of registrations[feature].requires) visit(dependency);
    visiting.delete(feature);
    visited.add(feature);
  }
  for (const feature of Object.keys(registrations)) visit(feature);
  return { defaults: manifest.defaults, rules, registrations, path: manifestPath };
}

const DELIVERY_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

//! Normalises the project list of one delivery config. A config without `projects[]`
//! carries exactly one project named after its own file — the pre-plan-700 shape,
//! which must keep loading unchanged.
function deliveryConfigProjects(config, configName) {
  if (config.projects === undefined) return [configName];
  if (!Array.isArray(config.projects) || config.projects.length === 0) {
    throw new Error(`delivery/${configName}.json: "projects" must be a non-empty array of project keys.`);
  }
  for (const key of config.projects) {
    if (typeof key !== 'string' || !DELIVERY_KEY_PATTERN.test(key)) {
      throw new Error(`delivery/${configName}.json: "projects" contains an invalid project key: ${JSON.stringify(key)}`);
    }
  }
  if (new Set(config.projects).size !== config.projects.length) {
    throw new Error(`delivery/${configName}.json: "projects" contains duplicates.`);
  }
  return [...config.projects];
}

//! Reads and validates one delivery/<name>.json. The result carries the normalised
//! `customer` and `projects[]`; `projectKey` is added by the resolving callers below.
function readDeliveryConfigFile(privateRoot, configName, manifest) {
  if (!DELIVERY_KEY_PATTERN.test(configName)) throw new Error(`Invalid delivery config name ${configName}.`);
  const path = join(privateRoot, 'delivery', `${configName}.json`);
  if (!existsSync(path)) throw new Error(`Delivery config not found: ${path}`);
  const config = readJson(path, `delivery/${configName}.json`);
  assertObject(config, `delivery/${configName}.json`);
  assertKnownKeys(config, DELIVERY_CONFIG_KEYS, `delivery/${configName}.json`);
  if (typeof config.project !== 'string' || !config.project.trim()) throw new Error('delivery.project is required.');
  if (config.customer !== undefined && (typeof config.customer !== 'string' || !DELIVERY_KEY_PATTERN.test(config.customer))) {
    throw new Error(`delivery/${configName}.json: "customer" must be a slug like the file name.`);
  }
  const projects = deliveryConfigProjects(config, configName);
  // A legacy file always carries at least one project (deliveryConfigProjects
  // rejects an empty list), so it is a `development` relationship by definition.
  return assertDeliveryFields(config, manifest, {
    customer: config.customer ?? configName, projects, kind: config.kind ?? 'development', configName, path,
  });
}

// ─── The customer register is read first (plan-434 §2.1) ─────────────────

/**
 * One deprecation warning per process, not per config read.
 *
 * `delivery/*.json` stays readable for exactly one transition version so a
 * checkout that has not run the migrator yet still delivers. Warning once keeps
 * the notice visible without burying the build log — several of these functions
 * are called per project in a loop.
 */
let legacyDeliveryWarned = false;
function warnLegacyDeliveryConfig(configName) {
  if (legacyDeliveryWarned) return;
  legacyDeliveryWarned = true;
  console.warn(`[delivery] delivery/${configName}.json is deprecated (plan-434 §2.1). `
    + 'Migrate it with `node scripts/migrate-delivery-config.mjs --apply`; '
    + 'delivery/*.json is read for one transition version only.');
}

/**
 * Base URL of the git hub: the environment override, else the shared constant.
 *
 * Two steps, and no third (plan-739 F6). `RV_FORGEJO_HUB_URL` points a rehearsal
 * at another hub; with nothing set, {@link DEFAULT_HUB_URL} from
 * `_rv-customers.mjs` answers — the ONE place the hub is named, imported here and
 * by the private `scripts/deliver-release.mjs`.
 *
 * The `delivery/*.json` URL fallback that used to sit between the two is gone
 * with those files. It only ever answered for a customer that HAD a legacy
 * config: acme and fabrikam resolved, hs-example, globex and contoso threw
 * "no hub base URL" unless the operator remembered the variable. That is the
 * defect this replaces, not a capability it removes. `loadDeliveryConfig`'s
 * legacy LOAD mode is untouched — only the URL scavenging is.
 */
function hubBaseUrl() {
  const override = process.env.RV_FORGEJO_HUB_URL;
  if (typeof override === 'string' && /^https?:\/\//i.test(override.trim())) return override.trim();
  return DEFAULT_HUB_URL;
}

/**
 * Why this register entry has no git delivery config today, or `null` when it
 * has one. The ONLY place that decision is made.
 *
 * It is asked before anything is translated, because the translation resolves a
 * licence key and a hub URL that an undeliverable customer legitimately does not
 * have: a `standard` customer has no CONNECT licence and no seed project, so
 * running it through {@link assertDeliveryFields} reports a missing licence key
 * where the truth is "this customer is not deliverable yet". Order of checks is
 * the fix — the checks themselves are unchanged.
 *
 * One reason today, a normal state of the register rather than a defect: a
 * non-git channel (`hosted-link`), published to the CDN like an internal
 * project, exactly as it was before the register existed.
 *
 * `kind: "standard"` used to be a second reason. Since plan-434 Phase 4 it is
 * not: a standard customer has an empty `delivery.projects` (the register
 * enforces that emptiness) and receives a PROJECTLESS workspace — the product
 * with an empty `projects/` folder they fill themselves. The ordering above
 * still matters, because a `hosted-link` customer has neither a licence key nor
 * a hub URL and must not be blamed for missing either.
 *
 * Exported since plan-434 Phase 5, because the batch release run has to filter
 * the register by exactly this rule. A second copy of it in `/deliver-release`
 * is how a customer silently drops out of — or into — a release.
 */
export function undeliverableReason(customer) {
  if (customer.delivery.channel !== 'git-workspace') {
    return `Customer "${customer.customer}" is a "${customer.delivery.channel}" customer, `
      + `no git delivery. See customers/${customer.customer}.json.`;
  }
  return null;
}

/**
 * Translates one register entry into the internal delivery-config shape every
 * caller of this module already consumes, then runs it through the unchanged
 * {@link assertDeliveryFields}.
 *
 * Nothing downstream learns that the register exists — that is the point. The
 * only visible change is `customer`, which is now the customer slug rather than
 * the config file name (§6.2: a wanted identity change, asserted separately).
 */
function deliveryConfigFromCustomer(privateRoot, customer, manifest) {
  // Deliverability first: see undeliverableReason. Nothing below this line may
  // touch secrets or the hub URL before the answer is known.
  const undeliverable = undeliverableReason(customer);
  if (undeliverable) throw new Error(undeliverable);
  // The shared commercial repository (plan-434 §2.7). Its consequence is carried
  // as a field rather than re-derived downstream: the generators must not have to
  // know what a Forgejo org is to know that nothing customer-specific may be
  // written. A missing licence value stops being fatal here because the shared
  // channel does not ship the key at all — the customer activates it themselves.
  const sharedRepo = isSharedForgejo(customer);
  const secrets = resolveCustomerSecrets(privateRoot, customer, { requireLicenseKey: !sharedRepo });
  const config = {
    project: customer.displayName,
    customer: customer.customer,
    projects: [...customer.delivery.projects],
    sharedRepo,
    extensions: customer.extensions ?? { enabled: false },
    // An empty `projects` IS the projectless delivery (plan-434 Phase 4); `kind`
    // travels with it so a log line, a report or a generated file can name the
    // relationship instead of inferring it from a length.
    kind: customer.kind,
    // plan-679 Phase 2: `support` decides whether the delivery carries the diagnosis package
    // (`deliversDiagnosis`). Carried so deliver.mjs can ask without re-reading the register.
    support: customer.support,
    tier: customer.delivery.tier,
    restrictedFeatures: [...customer.delivery.restrictedFeatures],
    remote: customerRemoteUrl(customer, hubBaseUrl()),
    mirror: customer.delivery.mirror,
    connectChannel: customer.delivery.connectChannel,
    connectLicenseKey: secrets.connectLicenseKey,
  };
  if (customer.delivery.compress !== undefined) config.compress = customer.delivery.compress;
  if (Array.isArray(customer.delivery.managedProjects)) config.managedProjects = [...customer.delivery.managedProjects];
  if (customer.share?.allowed === false) config.share = { allowed: false };
  if (secrets.requestyApiKey !== undefined) config.requestyApiKey = secrets.requestyApiKey;
  if (secrets.requestyBaseUrl !== undefined) config.requestyBaseUrl = secrets.requestyBaseUrl;
  return assertDeliveryFields(config, manifest, {
    customer: customer.customer,
    projects: config.projects,
    kind: customer.kind,
    configName: customer.customer,
    path: customerRegistryPath(privateRoot, customer.customer),
  });
}

/**
 * Lists every delivery configuration: register entries first, then the legacy
 * configs the register does not already cover.
 *
 * Customers with no git delivery are skipped here — today only a non-git
 * channel (`hosted-link`), see {@link undeliverableReason}. This list feeds the
 * delivery pipeline and the feature matrix, and a customer without a git
 * workspace has no entry to contribute. `loadDeliveryConfig` still reports them
 * by name, with the reason.
 *
 * A `standard` customer IS listed, with `projects: []`: the feature matrix has
 * to be able to answer "what is in the standard product" from the same source
 * the delivery uses (plan-434 Phase 4).
 *
 * Several entries may share ONE remote since §2.7 — every shared standard
 * customer points at `rv-commercial/realvirtual-commercial`. That is not a
 * conflict and is not reported as one; {@link sharedDeliveryTarget} is the
 * function that collapses them into a single target.
 *
 * Their slugs and project keys are `claimed` regardless, so a legacy
 * `delivery/*.json` of the same name is not picked up behind the register's back.
 */
export function listDeliveryConfigs(privateRoot, manifest = loadTierManifest(privateRoot)) {
  const configs = [];
  const claimed = new Set();
  for (const customer of listCustomers(privateRoot, { manifest })) {
    claimed.add(customer.customer);
    for (const key of customer.delivery.projects) claimed.add(key);
    if (undeliverableReason(customer)) continue;
    configs.push(deliveryConfigFromCustomer(privateRoot, customer, manifest));
  }
  const deliveryRoot = join(privateRoot, 'delivery');
  if (existsSync(deliveryRoot)) {
    for (const name of readdirSync(deliveryRoot).filter((entry) => entry.endsWith('.json')).sort()) {
      const configName = name.slice(0, -5);
      if (claimed.has(configName)) continue;
      const config = readDeliveryConfigFile(privateRoot, configName, manifest);
      if (claimed.has(config.customer) || config.projects.some((key) => claimed.has(key))) continue;
      warnLegacyDeliveryConfig(configName);
      configs.push(config);
    }
  }
  return configs.sort((a, b) => (a.configName < b.configName ? -1 : a.configName > b.configName ? 1 : 0));
}

/**
 * The ONE shared commercial repository and everybody who receives it, or `null`
 * when no customer is on the shared channel.
 *
 * Several customers legitimately resolve to the same remote here — that is the
 * whole point of §2.7 — so a caller that iterates deliveries must not read two
 * identical remotes as a conflict. This function is the honest form of that
 * question: it answers with the target once and names every participant, which
 * is what a release run needs to push the product to all of them in a single
 * pass (`/deliver-release`, coming).
 *
 * A per-customer delivery is unaffected: `deliver.mjs --customer <slug>` still
 * produces exactly ONE projectless delivery, with the same mechanics as before.
 * Only its destination happens to be shared.
 */
export function sharedDeliveryTarget(privateRoot, manifest = loadTierManifest(privateRoot)) {
  const shared = listCustomers(privateRoot, { manifest })
    .filter((customer) => isSharedForgejo(customer) && !undeliverableReason(customer));
  if (shared.length === 0) return null;
  return {
    org: SHARED_ORG,
    repo: SHARED_REPO,
    remote: customerRemoteUrl(shared[0], hubBaseUrl()),
    customers: shared.map((customer) => customer.customer).sort(),
  };
}

/**
 * True when some delivery config claims this key — a project key or, since
 * plan-434 Phase 4, a customer slug.
 *
 * A pure existence probe: it neither validates the config nor needs the tier
 * manifest, because it replaces an `existsSync` at call sites where "no config"
 * is a perfectly normal state (an internal-only project being deployed to Bunny).
 * Validation is `loadDeliveryConfig`'s job and happens when the config is used.
 *
 * The slug arm exists because a projectless customer has NO project key to ask
 * about: `hasDeliveryConfig(root, 'hs-example')` is the only question that can
 * be asked about them, and answering `false` would say "no git delivery" about a
 * customer who has one.
 */
export function hasDeliveryConfig(privateRoot, projectKey) {
  if (!DELIVERY_KEY_PATTERN.test(projectKey)) return false;
  // The register answers first, and answers `false` for any customer without a
  // git delivery: the question here is "is there a git delivery for this
  // project", and a `hosted-link` customer is published to the CDN exactly as
  // an internal project is. Contoso therefore keeps behaving as it does today.
  const owner = resolveCustomerForProject(privateRoot, projectKey);
  if (owner) return undeliverableReason(owner) === null;
  if (/^[a-z0-9][a-z0-9-]*$/.test(projectKey) && existsSync(customerRegistryPath(privateRoot, projectKey))) {
    // A probe never throws: an invalid entry is `loadDeliveryConfigByCustomer`'s
    // problem to report, at the moment the config is actually used.
    try {
      return undeliverableReason(loadCustomer(privateRoot, projectKey)) === null;
    } catch {
      return false;
    }
  }
  const deliveryRoot = join(privateRoot, 'delivery');
  if (existsSync(join(deliveryRoot, `${projectKey}.json`))) return true;
  if (!existsSync(deliveryRoot)) return false;
  return readdirSync(deliveryRoot).filter((name) => name.endsWith('.json')).some((name) => {
    try {
      const config = readJson(join(deliveryRoot, name), `delivery/${name}`);
      return Array.isArray(config?.projects) && config.projects.includes(projectKey);
    } catch {
      return false;
    }
  });
}

/**
 * Loads the internal, generator-owned delivery configuration for one project.
 *
 * The file name is no longer the project key. A repository may carry several
 * projects (§2.10), so the key is resolved: the same-named file first — which
 * keeps every existing single-project config working with no change at all —
 * then the `projects[]` list of every config. An ambiguous key is an error
 * rather than a first-match, because guessing here means delivering one
 * customer's project into another customer's repository.
 */
export function loadDeliveryConfig(privateRoot, projectKey, manifest = loadTierManifest(privateRoot)) {
  if (!DELIVERY_KEY_PATTERN.test(projectKey)) throw new Error(`Invalid project key ${projectKey}.`);
  // Register first. A hosted-link customer resolves here and then throws with
  // the reason, rather than falling through to "delivery config not found".
  const owner = resolveCustomerForProject(privateRoot, projectKey, { manifest });
  if (owner) return { ...deliveryConfigFromCustomer(privateRoot, owner, manifest), projectKey };
  const direct = join(privateRoot, 'delivery', `${projectKey}.json`);
  if (existsSync(direct)) {
    const config = readDeliveryConfigFile(privateRoot, projectKey, manifest);
    warnLegacyDeliveryConfig(projectKey);
    if (config.projects.includes(projectKey)) return { ...config, projectKey };
    throw new Error(`delivery/${projectKey}.json does not list "${projectKey}" in its projects [${config.projects.join(', ')}]. `
      + `Deliver one of those keys, or the whole customer with --customer ${config.customer}.`);
  }
  const matches = listDeliveryConfigs(privateRoot, manifest).filter((config) => config.projects.includes(projectKey));
  if (matches.length === 0) throw new Error(`Delivery config not found: ${direct}`);
  if (matches.length > 1) {
    throw new Error(`Project "${projectKey}" is claimed by more than one delivery config: `
      + `${matches.map((config) => `delivery/${config.configName}.json`).join(', ')}.`);
  }
  return { ...matches[0], projectKey };
}

//! Loads the delivery configuration of one customer, i.e. of one customer repository.
//! `projectKey` is set to the first project so single-project call sites keep working,
//! and to `null` for a projectless (`standard`) customer — the whole pipeline reads it
//! as "this delivery has no primary project" (plan-434 Phase 4).
export function loadDeliveryConfigByCustomer(privateRoot, customer, manifest = loadTierManifest(privateRoot)) {
  if (!DELIVERY_KEY_PATTERN.test(customer)) throw new Error(`Invalid customer ${customer}.`);
  // Register first, by slug — including customers with no git delivery, which
  // resolve here and then throw with the reason instead of "not found".
  if (/^[a-z0-9][a-z0-9-]*$/.test(customer) && existsSync(customerRegistryPath(privateRoot, customer))) {
    const entry = loadCustomer(privateRoot, customer, { manifest });
    const config = deliveryConfigFromCustomer(privateRoot, entry, manifest);
    return { ...config, projectKey: config.projects[0] ?? null };
  }
  const matches = listDeliveryConfigs(privateRoot, manifest)
    .filter((config) => config.customer === customer || config.configName === customer);
  if (matches.length === 0) throw new Error(`No delivery config for customer "${customer}" in ${join(privateRoot, 'delivery')}.`);
  if (matches.length > 1) {
    throw new Error(`Customer "${customer}" is claimed by more than one delivery config: `
      + `${matches.map((config) => `delivery/${config.configName}.json`).join(', ')}.`);
  }
  return { ...matches[0], projectKey: matches[0].projects[0] ?? null };
}

function assertDeliveryFields(config, manifest, extra) {
  if (!['core', 'commercial'].includes(config.tier)) throw new Error('delivery.tier must be core or commercial.');
  if (!Array.isArray(config.restrictedFeatures)
      || config.restrictedFeatures.some((feature) => typeof feature !== 'string' || !manifest.registrations[feature])) {
    throw new Error('delivery.restrictedFeatures contains an unknown feature.');
  }
  if (new Set(config.restrictedFeatures).size !== config.restrictedFeatures.length) {
    throw new Error('delivery.restrictedFeatures contains duplicates.');
  }
  if (typeof config.remote !== 'string' || !config.remote.trim()) throw new Error('delivery.remote is required.');
  if (config.mirror !== null && typeof config.mirror !== 'string') throw new Error('delivery.mirror must be a string or null.');
  if (!['stable', 'beta'].includes(config.connectChannel)) throw new Error('delivery.connectChannel must be stable or beta.');
  // CONNECT issues keys as LIC-XXXX-XXXX-XXXX (see LicenseStore's masked form). The previous
  // check demanded an "RVC1-" prefix that no real key carries, so a delivery could only pass it
  // with a made-up value — which is how RVC1-PLACEHOLDER reached a customer and left their
  // gateway unlicensed until someone typed a key by hand.
  // The pattern itself now lives in _rv-guards.mjs, so the customer register can
  // recognise the same shape without a second copy of it (plan-434 §2.3).
  //
  // A shared-repo delivery may have no key at all: it does not ship one (§2.7),
  // so demanding one would block a delivery over a value that is never written.
  // A key that IS present is still checked — a wrong-shaped one means the
  // register or the secrets file is wrong, and that is worth saying either way.
  const licenceOptional = config.sharedRepo === true && config.connectLicenseKey === undefined;
  if (!licenceOptional) {
    if (typeof config.connectLicenseKey !== 'string'
        || !CONNECT_LICENSE_KEY_PATTERN.test(config.connectLicenseKey.trim())) {
      throw new Error('delivery.connectLicenseKey must be a CONNECT key in the form LIC-XXXX-XXXX-XXXX.');
    }
    if (/placeholder|example|dummy|xxxx/i.test(config.connectLicenseKey)) {
      throw new Error('delivery.connectLicenseKey looks like a placeholder; deliver the customer\'s real key.');
    }
  }
  // Both optional: a --no-rag delivery needs neither, and REQUESTY_API_KEY in the environment still
  // wins over the config for a one-off run against another gateway.
  if (config.requestyApiKey !== undefined
      && (typeof config.requestyApiKey !== 'string' || !config.requestyApiKey.trim())) {
    throw new Error('delivery.requestyApiKey must be a non-empty string when present.');
  }
  if (config.requestyBaseUrl !== undefined
      && (typeof config.requestyBaseUrl !== 'string' || !/^https:\/\//i.test(config.requestyBaseUrl))) {
    throw new Error('delivery.requestyBaseUrl must be an https:// URL when present.');
  }
  return { ...config, ...extra };
}

function selectedDocumentation(manifest, profile, audience) {
  const docs = [...ALWAYS_DELIVERED_DOCS];
  const features = new Set(deliverableFeatures(manifest, null, profile, audience));
  for (const [doc, feature] of CONDITIONAL_DELIVERED_DOCS) {
    if (!manifest.registrations[feature]) {
      console.warn(`[customer-workspace] Skipping ${doc}: entitlement "${feature}" is not declared in tier-manifest.json.`);
      continue;
    }
    if (features.has(feature)) docs.push(doc);
  }
  return docs;
}

//! Generates the customer-specific private plugin entry point without any internal import.
//! Every adapter is a DYNAMIC import behind the same `useFeature` contract as the checked-in
//! `private-plugins.ts` (plan-652 Phase 1): same order, same isolation per feature, and each
//! adapter becomes its own chunk instead of being welded into the entry. The renderer is shared
//! with the private build's generated index (scripts/lib/feature-index.mjs, plan-2674 D9); the
//! selection stays deliverableFeatures() (entitlements unchanged).
export function generateCustomerPrivatePlugins(manifest, profile, audience) {
  const features = deliverableFeatures(manifest, null, profile, audience);
  // All adapter chunks are REQUESTED at once (they were one entry chunk before), then
  // registered one by one in manifest order: a serial await per import would turn the
  // former single download into a waterfall of round trips at boot (measured +17 %
  // model-loaded locally, plan-652 Phase 1, 2026-10-21).
  return renderCustomerWorkspacePlugins(features.map((id) => ({ id, adapter: manifest.registrations[id].adapter })));
}

//! Lists the customer's own project plugins under `projects/<key>/plugins/`.
//! Returns `{ file, name }` for every `*.ts`/`*.tsx` except the `index.ts` entry point,
//! where `name` is the file name without its extension (a readable label).
function listProjectPluginNames(workspaceRoot, projectKey) {
  // A projectless delivery has no plugin folder to look in, and no `projects/<key>`
  // path to build one from (plan-434 Phase 4).
  if (!projectKey) return [];
  const pluginsDir = join(workspaceRoot, 'projects', projectKey, 'plugins');
  if (!existsSync(pluginsDir)) return [];
  return readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => /\.tsx?$/.test(name) && name !== 'index.ts')
    .sort()
    .map((name) => ({ file: name, name: name.replace(/\.[^.]+$/, '') }));
}

//! Renders the feature matrix used internally and in customer workspaces.
//! For a single customer (customerProjectKey set, or `customerScoped`) it produces the
//! clearly separated categories: the always-included AGPL core, the tier-gated licensed
//! features, and — only where there is a project — the customer's own project plugins.
//! `projectPlugins` is the list from listProjectPluginNames.
//!
//! `customerScoped` exists for the projectless delivery: a standard customer must see
//! THEIR entitlements, not the internal registration list, and has no project key to be
//! recognised by (plan-434 Phase 4).
export function renderFeatureMatrix(manifest, deliveries, customerProjectKey = null, projectPlugins = null,
  { customerScoped = customerProjectKey !== null, audience, catalog } = {}) {
  // A config may now carry several projects, so membership decides — not the
  // single `projectKey` a resolving load happened to attach.
  const configs = customerProjectKey
    ? deliveries.filter((delivery) => (delivery.projects ?? [delivery.projectKey]).includes(customerProjectKey))
    : deliveries;
  const lines = ['# Delivered features', ''];

  lines.push('## Core (AGPL) - always included', '');
  lines.push('Included in every delivery (AGPL core).', '');
  for (const capability of coreCapabilities(catalog)) lines.push(`- ${capability}`);
  lines.push('');

  lines.push('## Licensed features', '');
  lines.push('Tier-gated commercial and restricted features; enabled per your licence.', '');
  // The column head names the delivery. In the shared repository that must not be the
  // display name of one customer, because every other one reads the same file (§2.7).
  // The trailing "Label" column names the public catalog row a registration belongs to
  // (plan-646), so `step-import` reads as "CAD import (…)". It is appended rather than put
  // next to the id so the leading `| id | tier | status |` cells keep their stable shape;
  // a registration without a catalog row (a restricted one) shows "-" (the workspace
  // documents are ASCII-only, see the customer-workspace test).
  const labels = catalogLabelsByRegistration(catalog);
  const headers = ['Feature', 'Tier', 'Status', ...configs.map((delivery) => deliveryDisplayName(delivery)), 'Label'];
  lines.push(`| ${headers.join(' | ')} |`);
  lines.push(`| ${headers.map(() => '---').join(' | ')} |`);
  // A customer must not read about features they were never given. For a single customer the
  // rows are exactly that customer's entitled set, so a restricted feature nobody assigned
  // (agents, omniverse) does not appear at all - not even as a "no". The internal report
  // (customerScoped === false) still lists every registration.
  const rows = customerScoped
    ? [...new Set(configs.flatMap((delivery) => deliverableFeatures(manifest, null, delivery, audience)))].sort()
    : Object.keys(manifest.registrations).sort();
  for (const feature of rows) {
    const tier = featureTier(manifest, feature);
    const status = manifest.registrations[feature].status ?? 'stable';
    const cells = configs.map((delivery) => {
      const enabled = tier === 'commercial'
        ? delivery.tier === 'commercial'
        : tier === 'restricted' && delivery.restrictedFeatures.includes(feature);
      return enabled ? 'yes' : 'no';
    });
    lines.push(`| ${feature} | ${tier} | ${status} | ${[...cells, labels.get(feature) ?? '-'].join(' | ')} |`);
  }
  lines.push('');
  // plan-652: features whose manifest `activation` is not just `startup` are delivered but
  // load on first use (mode, component type or command) - say so under the table instead of
  // a new column, so the table keeps its stable shape.
  const onDemand = rows.filter((feature) => {
    const activation = manifest.registrations[feature]?.activation;
    return Array.isArray(activation) && activation.some((trigger) => trigger !== 'startup');
  });
  if (onDemand.length > 0) {
    lines.push(`On demand (delivered, loaded on first use): ${onDemand.join(', ')}.`, '');
  }

  if (customerProjectKey) {
    lines.push('## Your project', '');
    const plugins = projectPlugins ?? [];
    if (plugins.length) {
      lines.push(`Your own project-specific code under \`projects/${customerProjectKey}/plugins/\` - developed together with realvirtual.`, '');
      for (const plugin of plugins) lines.push(`- \`${plugin.name}\` (${plugin.file})`);
    } else {
      lines.push(`No project plugins yet - add your first one under \`projects/${customerProjectKey}/plugins/\` (see [create-custom-plugin.md](recipes/create-custom-plugin.md)).`);
    }
    lines.push('');
  }

  lines.push('_Generated from tier-manifest.json and internal delivery profiles._', '');
  return lines.join('\n');
}

// Build-output directories that are never delivered: the generated workspace
// .gitignore excludes `**/node_modules/` and `**/dist/`. Link scans and the
// snapshot copy skip them outside realvirtual-web-dist/ so a --fast build-cache junction in
// node_modules cannot trip the link-reject guard; the guard stays fully active
// for all delivered content (e.g. a link inside projects/<key>/ still aborts).
const NON_DELIVERED_BUILD_DIRS = new Set(['node_modules', 'dist']);

function isNonDeliveredBuildDir(entry, rel = '') {
  // Vite public assets may contain these directory names. The delivered build is copied
  // verbatim; only build inputs elsewhere in the workspace are excluded.
  if (rel.startsWith('realvirtual-web-dist/')) return false;
  return NON_DELIVERED_BUILD_DIRS.has(entry.name.toLowerCase())
    && (entry.isDirectory() || entry.isSymbolicLink());
}

function copyReferencedDocImages(coreRoot, outputRoot, markdownFiles) {
  const imageRoot = join(coreRoot, 'docs', 'images');
  for (const markdownFile of markdownFiles) {
    const sourceMarkdown = join(coreRoot, markdownFile);
    if (!existsSync(sourceMarkdown)) continue;
    for (const { target } of markdownLinks(readFileSync(sourceMarkdown, 'utf8'))) {
      const source = resolve(dirname(sourceMarkdown), target);
      if (!isWithin(imageRoot, source) || !existsSync(source) || !statSync(source).isFile()) continue;
      const destination = join(outputRoot, relative(coreRoot, source));
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
    }
  }
}

//! Git-tracked paths under `public/models/`, relative to `public/`. Returns null when the core
//! tree carries no usable Git index (test fixtures) so the caller then delivers no models at
//! all instead of copying whatever happens to sit on disk.
function trackedPublicModels(coreRoot) {
  if (!existsSync(join(coreRoot, '.git'))) return null;
  try {
    return new Set(execFileSync('git', ['ls-files', '-z', '--', 'public/models'], { cwd: coreRoot })
      .toString('utf8').split('\0').filter(Boolean)
      .map((path) => toPosix(path).slice('public/'.length)));
  } catch {
    return null;
  }
}

//! Resolves the `public/models/` files a delivery ships FROM THE CORE TREE, relative to
//! `public/`.
//!
//! That is nothing at all: {@link copyDemoAssetsIntoCore} names the demo files it delivers and
//! copies them explicitly. What is left under `public/models/` is local scratch — CAD import
//! leftovers, other customers' geometry — which must never reach a customer workspace. The
//! Git-index intersection is kept as the guard it always was, so widening the (now empty)
//! allowlist still cannot ship untracked material.
function deliveredPublicModels(coreRoot) {
  const tracked = trackedPublicModels(coreRoot);
  if (!tracked) return new Set();
  return new Set();
}

//! The Git-tracked files under `projects/<key>`, as paths RELATIVE TO THAT FOLDER.
//!
//! The working tree of a project folder is a workshop: deleted geometry parked in `.trash/`,
//! autosaved `*-draft_*.glb`, `*.bak` copies of manifests. `PRIV/.gitignore` already keeps all
//! of it out of the repository, so the Git index — not the directory listing — is the statement
//! of what a project actually IS. 31 files and 153 MB of it were measured on 2026-09-07,
//! including 45 MB of deleted customer geometry that the working-tree copy would have handed to
//! the next customer (plan-739 F8).
//!
//! **The prefix strip is normative.** `git ls-files` answers in repository-relative form
//! (`projects/<key>/project.json`) while `copyTree` builds its `rel` against
//! `sourceRoot = projects/<key>` and therefore asks about `project.json`. Without the strip no
//! path ever matches, `copyTree` copies nothing, and the customer receives an EMPTY project
//! folder with no error anywhere.
//!
//! Returns null when the private tree carries no usable Git index — exactly like
//! {@link trackedPublicModels}, and for the same reason: test fixtures assemble a private root
//! on disk without a repository and must keep staging what is there. A real delivery cannot
//! take that branch, because `deliver.mjs` refuses to run unless the private repo is a clean
//! Git checkout.
function gitTrackedProjectFiles(privateRoot, key) {
  if (!existsSync(join(privateRoot, '.git'))) return null;
  const prefix = `projects/${key}/`;
  let listed;
  try {
    listed = execFileSync('git', ['ls-files', '-z', '--', `projects/${key}`],
      { cwd: privateRoot, maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
  } catch {
    return null;
  }
  const files = new Set(listed.split('\0').filter(Boolean).map(toPosix)
    .filter((path) => path.startsWith(prefix))
    .map((path) => path.slice(prefix.length)));
  // A folder that answers with nothing would be staged empty and shipped empty. That is the
  // exact silent failure the prefix rule above exists to prevent, so it is stated out loud
  // here as well rather than trusted to one line of string arithmetic.
  if (files.size === 0) {
    throw new Error(`No Git-tracked file under projects/${key} in ${privateRoot}. `
      + 'The delivery would ship an empty project folder — commit the project before delivering it.');
  }
  return files;
}

//! Every directory that holds a tracked file somewhere beneath it, in `copyTree`'s `rel` form.
//!
//! `copyTree` calls its filter for DIRECTORIES too, and `git ls-files` lists only files. A
//! filter that answers "not tracked" for a directory stops the descent right there and no
//! subdirectory is ever entered — so this set is not an optimisation, it is what lets nested
//! project content reach the customer at all.
function trackedDirectories(files) {
  const directories = new Set();
  for (const file of files) {
    const segments = file.split('/');
    for (let index = 1; index < segments.length; index++) {
      directories.add(segments.slice(0, index).join('/'));
    }
  }
  return directories;
}

//! Aborts when a tracked project file is an unfetched Git LFS pointer.
//!
//! The same 100-byte probe as {@link assertLfsPointer}, read the other way round: there the
//! pointer is what must be staged, here it is what must never be. A pointer whose object was
//! never pulled is a 130-byte text file where a model belongs, and nothing downstream notices
//! — not the build, not the size guard, not the customer until they open the project. Failing
//! the delivery is strictly better than completing it wrong (plan-739 F9).
export function assertNoUnfetchedLfsObjects(privateRoot, key, files) {
  const root = join(privateRoot, 'projects', key);
  for (const rel of files) {
    const absolute = join(root, rel);
    // A tracked path that is not on disk is a deleted-but-not-committed file; the untracked
    // guard reports that case with a far better message, so it is not duplicated here.
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
    const buffer = Buffer.alloc(100);
    const handle = openSync(absolute, 'r');
    let read = 0;
    try {
      read = readSync(handle, buffer, 0, buffer.length, 0);
    } finally {
      closeSync(handle);
    }
    if (buffer.subarray(0, read).toString('utf8').startsWith(LFS_POINTER_PREFIX)) {
      throw new Error(`projects/${key}/${rel} is an unfetched Git LFS pointer, not the file itself.\n`
        + `  Run "git lfs pull" in ${privateRoot} before delivering.`);
    }
  }
}

//! The delivery guards of the project's OWN files, applied to a library source folder that lives in the
//! private tree's `projects/` (plan-778 D3): a clean tree (the Git index is what ships) and no unfetched
//! LFS pointer. A library folder elsewhere (`--library`) is not a Git project of this tree and is left to
//! the LFS-pointer check of the trim itself.
export function libraryGitGuard(privateRoot) {
  const projectsRoot = resolve(privateRoot, 'projects');
  return (folder) => {
    const rel = relative(projectsRoot, resolve(folder));
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return;
    const key = rel.split(sep)[0];
    const tracked = gitTrackedProjectFiles(privateRoot, key);
    if (!tracked) return;
    assertProjectTreeClean(privateRoot, key);
    assertNoUnfetchedLfsObjects(privateRoot, key, tracked);
  };
}

//! Aborts when the project folder carries anything Git does not track.
//!
//! Modelled on `assertCleanTree` (deliver.mjs), narrowed to one project folder and widened to
//! untracked files: `--untracked-files=all` lists every file individually, and `.gitignore`
//! keeps the local junk out of the answer — ignored material reports as `!!`, which porcelain
//! omits. What is left is either work someone forgot to commit or material with no business in
//! a customer repository. Both are a decision for a human, not for the staging, which is why
//! this runs BEFORE anything is copied (plan-739 F9).
export function assertProjectTreeClean(privateRoot, key) {
  const status = execFileSync('git',
    ['status', '--porcelain', '--untracked-files=all', '--', `projects/${key}`],
    { cwd: privateRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }).trim();
  if (!status) return;
  const lines = status.split(/\r?\n/).filter(Boolean);
  throw new Error(`projects/${key} has ${lines.length} uncommitted change(s) in ${privateRoot}:\n`
    + lines.slice(0, 20).map((line) => `  ${line}`).join('\n')
    + (lines.length > 20 ? `\n  ... and ${lines.length - 20} more` : '')
    + '\n  Commit, delete or ignore them first — a delivery ships the Git index, never the working tree.');
}

// ─── The reference model is GONE (plan-737, was plan-735 Phase 1) ───────────
//
// `REFERENCE_MODEL_FILE`/`_PATH`/`_SETTINGS_PATH` and `referenceModelDocument()`
// lived here. They named ONE loose GLB that `copyDemoAssetsIntoCore()` dropped at
// `realvirtual-web/public/models/`, so that the generated deploy-root manifest of a
// projectless customer had at least one row to declare and the delivery booted into
// something rather than nothing.
//
// Since plan-737 every delivery carries the whole demo PROJECT
// (`projects/demo-realvirtual/`), which is the same reassurance in an honest shape:
// a real project the customer can open, edit and learn from, instead of a single
// orphan model wearing a generated manifest. So the generated root manifest stops
// claiming a document it does not own — it is a minimal EMPTY customer project now
// — and the guard that threw "the reference model is missing from the staged
// workspace" has nothing left to check, because there is no longer a model that the
// manifest could disagree with.

//! Header of a generated, vendor-owned manifest (plan-735 F3).
//!
//! It is a JSON object key rather than a comment because `project.json` is JSON:
//! `isValidProjectV2()` ignores unknown keys, so this travels intact through the
//! reader and stays visible to whoever opens the file. Saying it out loud is the
//! whole mitigation — the file sits in Zone A and every update replaces it
//! wholesale (§3.2, user decision "vendor-owned, and say so").
const GENERATED_MANIFEST_NOTICE =
  'GENERATED BY realvirtual — do not edit. This file is owned by the vendor and is '
  + 'replaced in full by every delivery update. To ship documents of your own, create a '
  + 'project under projects/ and keep them there; projects/ is never touched by an update.';

//! `stableDocumentId()` from `src/core/project/rv-project-documents.ts`, in Node.
//!
//! Deliberately a second implementation and not an import: this file is a plain
//! `.mjs` staging script with no TypeScript build step in front of it, and the
//! function it mirrors is a pure, path-derived hash whose whole contract is that
//! it produces the same answer everywhere. `tests/customer-workspace.node.test.ts`
//! asserts the two agree, which is what keeps the duplication honest.
function stableDocumentIdOf(path) {
  const clean = String(path ?? '').trim();
  const slug = clean
    .toLowerCase()
    .replace(/\.(scene\.)?(glb|gltf|json|splat|ksplat|ply)$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  let h = 2166136261;
  for (let i = 0; i < clean.length; i++) {
    h ^= clean.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return `doc_${slug || 'unnamed'}_${(h >>> 0).toString(36)}`;
}

//! Writes the generated deploy-root manifest of a PROJECTLESS delivery (plan-735 F2/F3).
//!
//! A standard customer buys the product, not a project, so nothing in the delivery
//! declares a document — `projects/` arrives empty and `public/project.json` (the
//! DEMO manifest) is filtered out of every customer workspace. Before plan-735 the
//! viewer papered over that with a synthetic manifest built from the build-time
//! glob; with both gone, this file is what makes the delivery a project.
//!
//! **Written after `copyCore()` has run**, from the projectless branch of the
//! staging function — never from `copyDemoAssetsIntoCore()`. `copyCore()` filters
//! `public/project.json` out of every customer delivery (the demo manifest must
//! not reach a customer, plan-726 F13), so a manifest generated before that pass
//! would delete itself. The filter is unchanged and still refuses the demo one.
//!
//! ## It declares NOTHING since plan-737 — and that is the point
//!
//! It used to carry one row for the delivered reference model, so a projectless
//! delivery had something to open. The demo project travels whole now
//! (`projects/demo-realvirtual/`), so this manifest goes back to describing what it
//! actually is: the customer's OWN, still-empty project at the deploy root. An
//! empty `documents[]` is the truthful statement — the customer has bought the
//! product and has not authored anything yet — and it removes the last place where
//! a customer's manifest named a vendor file.
//!
//! `settings.defaultModel` is empty for the same reason: the delivery's first-run
//! target is the demo PROJECT, resolved as a project rather than smuggled in as
//! this project's start document.
function writeGeneratedDeliveryManifest(coreOutput, delivery) {
  // NO customer identity in the shared repository — the same rule, and the same
  // reason, as the `connectLicensePrefill` guard in `generatedSettings()`
  // (plan-434 §2.7). `deliver-release.mjs` collapses all standard customers into
  // one target and drives the build with `shared.customers[0]`, so whichever slug
  // sorts first stamped its name into a file EVERY standard customer receives:
  // `rv-commercial/realvirtual-commercial` shipped `prj_delivery_hs-example` /
  // "Example University" to all of them (observed on a customer install
  // 2026-09-12). Blanking the customer here routes the identity through this
  // function's own neutral fallbacks — `prj_delivery_standard` / `delivery` — and
  // through `deliveryDisplayName()` for the name, which already answers
  // `SHARED_DISPLAY_NAME` for this channel. The guard is on `sharedRepo`, not on
  // the value, so a resolvable customer still is not written.
  const shared = delivery?.sharedRepo === true;
  const customer = shared ? '' : String(delivery?.customer ?? '').trim();
  const slug = customer.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const manifest = {
    _generated: GENERATED_MANIFEST_NOTICE,
    schemaVersion: 2,
    id: `prj_delivery_${slug || 'standard'}`,
    name: String(deliveryDisplayName(delivery) ?? '').trim() || 'realvirtual WEB',
    canonicalName: slug || 'delivery',
    // `customer`, not the `delivery` this used to write (plan-739 F14). There is no `delivery`
    // kind: `PROJECT_KINDS` in scripts/_rv-guards.mjs is `library | customer | demo | internal | examples`, and
    // `validate-project.mjs` FAILS — not warns — on anything outside it, so the manifest the two
    // standard customers receive could not pass the validator that guards their own repository.
    // `customer` is also the truthful answer: this file is the deploy-root project OF a customer,
    // still empty because they have not authored anything yet. Widening the enum was the
    // alternative and was rejected: a fourth kind would have to be taught to the browser type
    // (RvProjectKind), the migrator, the ambient declarations and the foreign-name guard, all to
    // describe a folder that is already exactly what `customer` means.
    kind: 'customer',
    activeSceneId: null,
    settings: {},
    documents: [],
  };
  const destination = join(coreOutput, 'public', 'project.json');
  writeFileSync(destination, JSON.stringify(manifest, null, 2) + '\n');
}

//! Stages the whole demo project into the STAGING TREE as `projects/demo-realvirtual/`
//! (plan-737 F4).
//!
//! ## Delete-then-copy — of the STAGING folder only
//!
//! The `rmSync` below deletes a folder in the freshly built staging tree, never anything
//! in a customer's repository. Staging is rebuilt from scratch on every run, and the
//! delete makes that rebuild total: a document we stopped shipping must not survive in
//! the staged demo because a previous run put it there. Nothing here is anybody's work,
//! so there is nothing to merge.
//!
//! ## What reaches the customer is decided elsewhere, and it is SEED-ONCE (plan-738)
//!
//! `applySnapshot()` owns that, and it treats this folder exactly like every other folder
//! under `projects/`: it arrives once, seeded on the FIRST delivery into a repository, and
//! is never overwritten afterwards unless the operator names it in `--projects`, with a
//! preview and a confirmation. An ordinary update replaces everything OUTSIDE `projects/`
//! and writes nothing inside it.
//!
//! This paragraph used to say the opposite — that the folder is ZONE A, "replaced on every
//! delivery", the one exception to the customer's territory. Plan-738 removed the zones and
//! with them that exception: one rule for all of `projects/`, demo included. The demo's own
//! `demo.knowledge.md`, `WEB/CLAUDE.md` and the generated README all state the seed-once
//! rule; tests/demo-project-contract.node.test.ts keeps the four of them from drifting apart
//! again, because a customer who is told their edits are doomed will not make any.
//!
//! ## Windows failure paths
//!
//! `rmSync` can throw `EBUSY`/`EPERM` when a viewer, an indexer or an editor holds a
//! handle inside the folder. `maxRetries` covers the transient case; a persistent one
//! is reported with the path so the operator can close whatever holds it. A partially
//! deleted folder is not repaired here — it is crash-only: the next run deletes it
//! again from the top, which is safe precisely because nothing in it is worth keeping.
export function copyDemoRealvirtualFolder(coreRoot, destinationRoot) {
  const source = join(coreRoot, 'public', DEMO_PROJECT_FOLDER);
  if (!existsSync(source)) return false;
  const target = join(destinationRoot, 'projects', DEMO_PROJECT_FOLDER);
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    throw new Error(
      `Cannot replace the delivered demo project at ${target}: ${error?.message ?? error}. `
      + 'Something is holding a file inside it (an open viewer, an editor, a virus scanner). '
      + 'Close it and run the delivery again — this STAGED folder is rebuilt from scratch every '
      + 'time, so a half-deleted one is repaired by the next run.',
    );
  }
  copyTree(source, target);
  return true;
}

function copyCore(coreRoot, outputRoot, deliveredDocs, publicModels = new Set(), opts = {}) {
  // includePublicDemoContent: the PUBLIC demo deploy ships realvirtual's own curated
  // scenes/ (Examples incl. DemoPlanner) and aasx/ (AAS supplier demos: Festo, SEW,
  // Bosch). Customer deliveries never get them — they are demo content, not product.
  const { includePublicDemoContent = false, includeGeneratedFiles = false } = opts;
  for (const name of CORE_FILES) {
    const source = join(coreRoot, name);
    if (existsSync(source)) copyFileSync(source, join(outputRoot, name));
  }
  const embedPackagePath = join(outputRoot, 'package.json');
  if (existsSync(embedPackagePath)) {
    const pkg = readJson(embedPackagePath);
    pkg.scripts ??= {};
    pkg.scripts['build:embed-pro'] = 'vite build --config vite.embed-pro.workspace.config.ts';
    writeFileSync(embedPackagePath, JSON.stringify(pkg, null, 2) + '\n');
  }
  for (const name of includeGeneratedFiles ? CORE_GENERATED_FILES : []) {
    const source = join(coreRoot, name);
    if (!existsSync(source)) continue;
    mkdirSync(dirname(join(outputRoot, name)), { recursive: true });
    copyFileSync(source, join(outputRoot, name));
  }
  for (const name of deliveredDocs) {
    const source = join(coreRoot, name);
    if (existsSync(source)) copyFileSync(source, join(outputRoot, name));
  }
  copyReferencedDocImages(coreRoot, outputRoot, ['README.md', ...deliveredDocs]);
  stageWasmSourceTree(join(coreRoot, 'src'), join(outputRoot, 'src'));
  // The MCP help tool imports these recipes with `?raw`, so they are BUILD INPUT of the core tree,
  // not just reading material. They are staged into the workspace-level recipes/ as well (that copy
  // is what the customer reads); leaving them out here resolved to nothing and failed `vite build`
  // with "Could not resolve ../../../recipes/…" after the whole workspace had already been staged.
  mkdirSync(join(outputRoot, 'recipes'), { recursive: true });
  for (const name of STATIC_CORE_RECIPES) {
    const source = join(coreRoot, 'recipes', name);
    if (!existsSync(source)) throw new Error(`Static recipe missing from the core repo: ${source}`);
    copyFileSync(source, join(outputRoot, 'recipes', name));
  }
  // Directories on the path to a delivered model; a models/ directory outside this set is never
  // entered, so no empty placeholder folders reach the workspace.
  const modelDirectories = new Set();
  for (const rel of publicModels) {
    const segments = rel.split('/');
    for (let index = 1; index < segments.length; index++) modelDirectories.add(segments.slice(0, index).join('/'));
  }
  copyTree(join(coreRoot, 'public'), join(outputRoot, 'public'), (path, entry) => {
    const rel = toPosix(path);
    const normalized = rel.toLowerCase();
    if (!includePublicDemoContent) {
      if (normalized === 'scenes' || normalized.startsWith('scenes/')) return false;
      if (normalized === 'aasx' || normalized.startsWith('aasx/')) return false;
      // The demo used to be filtered out here as well, one rule alongside
      // `scenes/` and `aasx/`, on the argument that a customer gets it as a
      // PROJECT (`projects/demo-realvirtual/`, `copyDemoRealvirtualFolder()`)
      // and must not ALSO carry it on their deploy root.
      //
      // THAT RULE IS GONE, because the place it sent the demo to is not served.
      // A delivered workspace serves `realvirtual-web/` and nothing above it,
      // so `projects/` is reachable through the File System Access picker only,
      // and nothing pre-links it (`rv-project/linked` is written by the user's
      // Add/relink flows alone since plan-743). Meanwhile the dashboard lists
      // the `DemoRealvirtual` row UNCONDITIONALLY, "because a deploy serves it
      // over HTTP" — so filtering the folder off the deploy root left every
      // standard customer with a demo row that 404s on click.
      //
      // Shipping it at the deploy root cannot hijack their boot: the
      // `deployedManifest && hasDeployedManifest` branch in `ProjectStore`
      // outranks the demo branch precisely so that "a customer deploy carries
      // both" resolves to the customer's own project. The cost is the demo's
      // bytes twice in the workspace (here and under `projects/`), accepted by
      // user decision 2026-09-12 in exchange for a demo that opens.
    }
    // The bundled component library is curated by copyLibraryIntoCore, which writes
    // a matching reduced project.json. Copying the tree
    // wholesale here would ship every category plus the full library project.json and silently defeat
    // that curation.
    if (normalized === 'library' || normalized.startsWith('library/')) return false;
    if (normalized !== 'models' && !normalized.startsWith('models/')) return true;
    return entry.isDirectory() ? modelDirectories.has(rel) : publicModels.has(rel);
  });
  for (const name of CORE_DIRS) {
    const source = join(coreRoot, name);
    if (existsSync(source)) {
      copyTree(source, join(outputRoot, name), (rel) => `${name}/${rel}` !== CUSTOMER_POLICY_FILE);
    }
  }
  const livesyncKit = join(coreRoot, LIVESYNC_KIT_DIR);
  if (existsSync(livesyncKit)) copyTree(livesyncKit, join(outputRoot, LIVESYNC_KIT_DIR), livesyncStagingFilter);
  mkdirSync(join(outputRoot, 'scripts'), { recursive: true });
  for (const name of CORE_SCRIPT_FILES) {
    const source = join(coreRoot, 'scripts', name);
    if (!existsSync(source)) continue;
    const target = join(outputRoot, 'scripts', name);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
}

export function sourceAllowed(resolved, profile) {
  if (resolved.tier === 'commercial') return profile.tier === 'commercial';
  if (resolved.tier === 'restricted') return (profile.restrictedFeatures ?? []).includes(resolved.feature);
  return false;
}

// The private package pulls NVIDIA's Omniverse library from NVIDIA's own registry. A customer has
// neither the entitlement nor the registry credentials, so every trace of it is pruned out of the
// delivered manifest and lockfile.
//! Private asset folders (`<private>/assets/<folder>`) staged together with their feature (plan-550 F12).
const PRIVATE_FEATURE_ASSET_DIRS = [['cinematic-render', 'oidn'], ['cinematic-render', 'envmaps']];
const PRUNED_PRIVATE_SCOPE = '@nvidia/';
const LOCK_DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

function prunedDependencyMap(map) {
  return Object.fromEntries(Object.entries(map ?? {})
    .filter(([name]) => !name.toLowerCase().startsWith(PRUNED_PRIVATE_SCOPE)));
}

//! The package name a lockfile v2/v3 `packages` key installs, e.g. `a/node_modules/@scope/b` -> `@scope/b`.
function lockEntryName(key) {
  const marker = key.lastIndexOf('node_modules/');
  return marker === -1 ? '' : key.slice(marker + 'node_modules/'.length);
}

//! Resolves one dependency edge the way node does: the requesting package's own node_modules
//! first, then every enclosing one, ending at the workspace root. Returns null when the edge has
//! no entry in this lockfile (an optional dependency npm skipped, or a name pruned away).
function resolveLockKey(packages, fromKey, dependencyName) {
  const scopes = [fromKey];
  let scope = fromKey;
  while (scope.includes('node_modules/')) {
    scope = scope.slice(0, scope.lastIndexOf('node_modules/')).replace(/\/+$/, '');
    scopes.push(scope);
  }
  if (!scopes.includes('')) scopes.push('');
  for (const candidate of scopes) {
    const key = candidate ? `${candidate}/node_modules/${dependencyName}` : `node_modules/${dependencyName}`;
    if (Object.prototype.hasOwnProperty.call(packages, key)) return key;
  }
  return null;
}

//! Prunes @nvidia out of the REAL private lockfile instead of synthesizing a new one.
//!
//! `npm ci` refuses a lockfile whose `packages` map does not describe the tree it has to install -
//! it needs `resolved` and `integrity` per package - and answers a synthetic root-only lockfile
//! with the EUSAGE help dump. That stayed invisible while @nvidia was the only dependency and the
//! pruned manifest came out empty; the first dependency that survives the pruning
//! (@dimforge/rapier3d-compat) turns it into a hard delivery failure. So every surviving entry is
//! carried over unchanged - integrity, resolved, engines, licence, transitive edges - and only
//! what is reachable exclusively through @nvidia is dropped. Nothing is resolved online: the
//! result is a pure function of the lockfile that is already checked in.
function prunePrivateLockfile(lock, manifest) {
  const packages = lock.packages ?? {};
  const pruned = { ...lock, name: manifest.name, version: manifest.version };
  const roots = Object.keys(packages).filter((key) => !key.includes('node_modules/'));
  const entries = { ...packages };
  for (const key of roots) {
    const entry = { ...entries[key] };
    for (const field of LOCK_DEPENDENCY_FIELDS) {
      if (entry[field]) entry[field] = prunedDependencyMap(entry[field]);
    }
    if (key === '') {
      if (entry.name) entry.name = manifest.name;
      if (entry.version) entry.version = manifest.version;
    }
    entries[key] = entry;
  }
  // Reachability from the pruned roots. A package the delivery still needs is kept even when
  // @nvidia happened to depend on it as well; only what nothing else can reach disappears. An
  // unresolvable edge is simply skipped - keeping one entry too many costs a download, dropping
  // one breaks `npm ci`.
  const reachable = new Set(roots);
  const queue = [...roots];
  while (queue.length) {
    const key = queue.shift();
    const entry = entries[key];
    if (!entry) continue;
    const edges = [];
    for (const field of LOCK_DEPENDENCY_FIELDS) edges.push(...Object.keys(entry[field] ?? {}));
    // A `link: true` entry is only a pointer; the real tree hangs off its target.
    if (entry.link && typeof entry.resolved === 'string' && !reachable.has(entry.resolved)
      && Object.prototype.hasOwnProperty.call(entries, entry.resolved)) {
      reachable.add(entry.resolved);
      queue.push(entry.resolved);
    }
    for (const name of edges) {
      if (name.toLowerCase().startsWith(PRUNED_PRIVATE_SCOPE)) continue;
      const resolved = resolveLockKey(entries, key, name);
      if (!resolved || reachable.has(resolved)) continue;
      if (lockEntryName(resolved).toLowerCase().startsWith(PRUNED_PRIVATE_SCOPE)) continue;
      reachable.add(resolved);
      queue.push(resolved);
    }
  }
  pruned.packages = Object.fromEntries(Object.entries(entries).filter(([key]) => reachable.has(key)));
  // lockfileVersion 1/2 carry a second, legacy tree. It is advisory next to `packages`, but a
  // delivered file must not name the private registry anywhere, so the same names go from it.
  if (lock.dependencies) pruned.dependencies = pruneLegacyLockTree(lock.dependencies);
  return pruned;
}

function pruneLegacyLockTree(tree) {
  return Object.fromEntries(Object.entries(tree)
    .filter(([name]) => !name.toLowerCase().startsWith(PRUNED_PRIVATE_SCOPE))
    .map(([name, entry]) => {
      if (!entry || typeof entry !== 'object') return [name, entry];
      const next = { ...entry };
      if (next.dependencies) next.dependencies = pruneLegacyLockTree(next.dependencies);
      if (next.requires) next.requires = prunedDependencyMap(next.requires);
      return [name, next];
    }));
}

/**
 * The private package.json as a customer workspace receives it — every dependency field pruned of
 * what a customer cannot install (plan-679 Phase 3: exported as a pure function so the static
 * notices test judges a delivery tier by exactly the manifest the staging writes).
 *
 * The pruning is tier-independent today: no delivery tier carries the pruned scope.
 */
export function prunedPrivateManifest(manifest) {
  const pruned = { ...manifest };
  for (const field of LOCK_DEPENDENCY_FIELDS) {
    if (pruned[field]) pruned[field] = prunedDependencyMap(pruned[field]);
  }
  return pruned;
}

function writePrunedPrivatePackage(privateRoot, destination) {
  const manifest = prunedPrivateManifest(readJson(join(privateRoot, 'package.json')));
  writeFileSync(join(destination, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
  const lockPath = join(privateRoot, 'package-lock.json');
  if (!existsSync(lockPath)) {
    throw new Error(`The private package has no package-lock.json (${lockPath}). The delivered workspace `
      + 'installs it with `npm ci`, which needs the real, resolved lockfile - run `npm install` in the '
      + 'private package and commit the result.');
  }
  const lock = prunePrivateLockfile(readJson(lockPath), manifest);
  writeFileSync(join(destination, 'package-lock.json'), JSON.stringify(lock, null, 2) + '\n');
}

//! Whether `@rv-ext` is wired (tsconfig paths/include and the generated vite config). Demo/public:
//! never. Hosted channel: only when the register enables it (fail-closed). Every customer workspace
//! delivery (development and standard): ALWAYS (Thomas 2026-12-03) - the stub covers a missing
//! folder, so no `extensions/` means no-op. Without a delivery (an unscoped build) nothing is wired.
export function extensionsWiringEnabled(delivery, { hosted = false, publicDemo = false } = {}) {
  if (publicDemo || !delivery) return false;
  if (hosted || delivery.channel === 'hosted-link') return delivery.extensions?.enabled === true;
  return true;
}

export function writeWorkspaceTsconfig(coreOutput, extensionsEnabled = false) {
  const config = readJson(join(coreOutput, 'tsconfig.json'));
  config.compilerOptions.paths['@rv-private/*'] = ['../realvirtual-web-pro/src/*', 'src/private-stubs/*'];
  config.compilerOptions.paths['@rv-projects/*'] = ['../projects/*', '../realvirtual-web-pro/projects/*', 'src/private-stubs/projects/*'];
  config.compilerOptions.paths['@rv-ext'] = extensionsEnabled ? ['../extensions', 'src/ext-stubs'] : ['src/ext-stubs'];
  config.compilerOptions.paths['@rv-ext/*'] = extensionsEnabled ? ['../extensions/*', 'src/ext-stubs/*'] : ['src/ext-stubs/*'];
  config.include = ['src', 'tests', '../realvirtual-web-pro/src', '../projects', ...(extensionsEnabled ? ['../extensions'] : [])];
  writeFileSync(join(coreOutput, 'tsconfig.full.json'), JSON.stringify({ extends: './tsconfig.json', include: config.include }, null, 2) + '\n');
  const vitePath = join(coreOutput, 'vite.config.ts');
  if (existsSync(vitePath)) writeFileSync(vitePath,
    `process.env.RV_EXTENSIONS_DIR = __rvExtensionFileURLToPath(new URL(${extensionsEnabled ? "['index.ts', 'index.tsx'].some(f => __rvExtensionExists(new URL('../extensions/' + f, import.meta.url))) ? '../extensions' : './src/ext-stubs'" : "'./src/ext-stubs'"}, import.meta.url));\n`
    + `import { fileURLToPath as __rvExtensionFileURLToPath } from 'node:url';\nimport { existsSync as __rvExtensionExists } from 'node:fs';\n`
    + readFileSync(vitePath, 'utf8'));
  writeFileSync(join(coreOutput, 'tsconfig.json'), JSON.stringify(config, null, 2) + '\n');
}

function bareDefaultModel(project) {
  const configured = project?.settings?.defaultModel ?? project?.defaultModel ?? '';
  return configured ? basename(String(configured).replace(/\\/g, '/')) : '';
}

/**
 * The delivered `public/settings.json`.
 *
 * `options.omitDefaultModel` (plan-721 F7) leaves the key out ENTIRELY rather
 * than blanking it — an appliance delivery boots from `project.json`, which has
 * been the single source of truth for what a project contains since plan-716,
 * and a second copy of "which document opens first" baked into the runtime is
 * exactly the LOP-116 class of bug: two answers that drift apart, with the
 * stale one winning because it is the one the code reads first.
 *
 * An option rather than a fourth copy of this function. The three shapes a
 * delivery can take already differ only in which keys they carry, and the way
 * to keep them consistent is to keep them in one place — cloning it for the
 * appliance would guarantee that the next key added lands in three of four.
 *
 * `options.modeLock` is the other half of the same delivery (F5): the box comes
 * up locked into that workspace mode and cannot leave it.
 * Set selfHosted to true (./) or a directory path only for a dedicated origin.
 * Ordinary workspaces can also be served by CONNECT and must omit the marker.
 */
export function generatedSettings(project, delivery, connectPin, options = {}) {
  const settings = {};
  // Key ORDER is part of what the existing callers get: the previous shape put
  // `defaultModel` first, so it is written first whenever it is written at all.
  if (options.omitDefaultModel !== true) settings.defaultModel = bareDefaultModel(project);
  settings.connectChannel = delivery.connectChannel;
  // NO prefill in the shared repository (plan-434 §2.7): settings.json is a
  // delivered file, and in a repository every standard customer can read, one
  // customer's licence key would be visible to all of them. It is left out
  // entirely rather than blanked — an empty string reads as "no licence", while
  // an absent key lets CONNECT ask for one. The guard is on `sharedRepo` and not
  // on the value, so a key that happens to be resolvable still is not written.
  if (delivery.sharedRepo !== true) settings.connectLicensePrefill = delivery.connectLicenseKey;
  settings.analytics = { googleAnalyticsId: '' };
  if (connectPin) settings.connectDownload = { channel: delivery.connectChannel, ...connectPin };
  // Only when asked for: appended rather than woven in, so a delivery
  // that does not lock produces a byte-identical file to the one it produced
  // before this option existed.
  const modeLock = typeof options.modeLock === 'string' ? options.modeLock.trim() : '';
  if (modeLock !== '') settings.mode = { lock: modeLock };
  if (options.selfHosted !== undefined && options.selfHosted !== false) {
    const base = options.selfHosted === true ? './' : options.selfHosted;
    if (!isSelfHostedBase(base)) throw new Error('selfHosted requires true or a directory path ending in /');
    settings.selfHosted = { base };
  }
  // Append only the operator lock, preserving every other delivery byte for byte.
  if (delivery.share?.allowed === false) settings.share = { allowed: false };
  return settings;
}

/**
 * ` (BETA)` for a feature the manifest marks `status: "beta"`, `''` otherwise.
 *
 * FEATURES.md has said this in its `Status` column since the matrix existed; the
 * README's licensed-features list said nothing, so a customer reading the file
 * they are actually pointed at could not tell a finished feature from one still
 * moving. Same source (`tier-manifest.json`), same statement, two renderings.
 */
function featureBetaSuffix(manifest, feature) {
  return manifest?.registrations?.[feature]?.status === 'beta' ? ' (BETA)' : '';
}

function generateReadme(delivery, projectKey, model, features, projectPlugins = null, hasDiagnosis = true, manifest = null, catalog = undefined) {
  const plugins = projectPlugins ?? [];
  // The projectless (standard) delivery: the product with an empty `projects/`
  // folder. Every sentence that names a delivered project folder has to say
  // something true here — which is "you create one", not "yours is at …".
  const projectless = !projectKey;
  const projectPath = projectless ? 'projects/<your-project>' : `projects/${projectKey}`;
  // The suggested local folder. In the shared repository it must not be a customer slug
  // (§2.7) — it is the repository's own name, which is also what `git clone` produces.
  const shared = delivery.sharedRepo === true;
  const cloneFolder = shared ? sharedCloneFolder()
    : (projectKey ?? (typeof delivery.customer === 'string' && delivery.customer.trim()
      ? delivery.customer.trim() : 'realvirtual-web'));
  const licensedBlock = features.length
    ? features.map((feature) => `- \`${feature}\`${featureBetaSuffix(manifest, feature)}`).join('\n')
    : '- None enabled for this profile.';
  const projectBlock = plugins.length
    ? plugins.map((plugin) => `- \`${plugin.name}\` (${plugin.file})`).join('\n')
    : `- No project plugins yet - add your first one under \`${projectPath}/plugins/\` (see [create-custom-plugin.md](recipes/create-custom-plugin.md)).`;
  const remote = typeof delivery.remote === 'string' && delivery.remote.trim()
    ? delivery.remote.trim()
    : '<REMOTE-URL>';
  const customerModel = model || (projectless ? 'the bundled demo model' : 'the configured customer model');
  // The three prerequisites. They are stated as requirements rather than as "what the
  // installer would have brought along", because there is no installer route any more.
  const prerequisiteBullets =
    `- **Node.js ${REQUIRED_NODE_MAJOR} LTS (required):** The workspace does not run without it. Download the Windows Installer (.msi, LTS ${REQUIRED_NODE_MAJOR}) from [nodejs.org](https://nodejs.org/) and keep the "Add to PATH" option enabled, or run \`winget install OpenJS.NodeJS.LTS\`. On Linux and macOS, use your package manager or [nvm](https://github.com/nvm-sh/nvm). **After installing, close the terminal and open a new one** - in an IDE such as VS Code, close the IDE itself - because a running terminal keeps the old PATH. Then verify with \`node --version\` and \`npm --version\`; \`node --version\` must report v${REQUIRED_NODE_MAJOR} or newer (the delivered version is pinned in \`.nvmrc\`).\n` +
    (hasDiagnosis
      ? `- **Git and Git LFS:** Install both, then check them with \`git --version\` and \`git lfs version\`. Run \`git lfs install\` once on your computer. Git LFS is critical because \`connect/rag.zip\` is an LFS object; without Git LFS, Git downloads only a small pointer file and the diagnosis function cannot start.\n`
      : `- **Git and Git LFS:** Install both, then check them with \`git --version\` and \`git lfs version\`. Run \`git lfs install\` once on your computer. Git LFS is critical because the delivered models are LFS objects; without Git LFS, Git downloads only small pointer files and the models cannot load.\n`) +
    `- **Disk and network:** Keep about 2 GB of free disk space and allow network access to \`git.realvirtual.io\` and \`web.realvirtual.io\` for the CONNECT download.\n\n`;
  // ONE documented route, and it is plain Git. The "realvirtual WEB dev" one-click installer
  // used to lead this section and bring Node.js and Git along; it is switched off for now and
  // is therefore not mentioned at all — not even as an alternative, because a download link to
  // something we do not currently support is worse than no link. Anyone working in this
  // workspace develops in it, and can install Git and Node.js.
  //
  // Consequence, accepted deliberately: the generated README of an own-repo delivery changes
  // too. This section is identical for every delivery; only `remote` and the suggested folder
  // differ, and the folder is neutral in the shared repository (see cloneFolder above).
  const gettingStarted =
    `## How to get started\n\n` +
    `This workspace is an ordinary Git repository: clone it, start it once, and take updates with \`git pull\`.\n\n` +
    `### What you need installed\n\n` +
    prerequisiteBullets +
    `### Set the workspace up\n\n` +
    `1. Open PowerShell on Windows, or a terminal on Linux/macOS.\n` +
    `2. Clone this repository into a short local folder such as \`D:\\git\\${cloneFolder}\`, not one inside OneDrive: the sync client would try to upload every one of the tens of thousands of files in the workspace. Then open the cloned folder.\n\n` +
    `   \`git clone ${remote}\`\n\n` +
    `3. Start the workspace **from the repository root**, the folder that contains \`start.ps1\` next to \`realvirtual-web/\`. Do not run the start script from inside \`realvirtual-web/\`:\n\n` +
    `   - **Windows:** Run \`powershell -NoProfile -ExecutionPolicy Bypass -File .\\start.ps1\`. The \`-ExecutionPolicy Bypass\` option avoids the common local-script policy error. Alternatively, right-click \`start.ps1\` and select **Run with PowerShell**.\n` +
    `   - **Linux and macOS:** Run \`./start.sh\`.\n\n` +
    `   \`start.ps1\` prepares the workspace by calling \`setup.ps1\` and then starts realvirtual CONNECT, which serves the viewer itself. \`setup.ps1\` can also be run on its own after a \`git pull\`; it starts nothing.\n\n` +
    `4. Take updates with \`git pull\` in the workspace folder and start again the same way. If the pull changed the dependencies, run \`setup.ps1\` (Linux: \`setup.sh\`) once before starting.\n\n`;
  return `# ${deliveryDisplayName(delivery)}\n\n` +
    (projectless
      ? `This repository is your ready-to-run realvirtual WEB workspace. It ships the viewer, realvirtual CONNECT and the demo model; your own machine models and code go into \`projects/\`, which starts out empty. See [Create your first project](#create-your-first-project) below.\n\n`
      : `This repository is your ready-to-run realvirtual WEB workspace for \`${customerModel}\`.\n\n`) +
    `Data protection, hosting, and access control are described under [Your private workspace](#your-private-workspace) in the reference section below.\n\n` +
    gettingStarted +
    `## The first start\n\n` +
    `Wait for the first start to finish. It installs the npm dependencies, downloads realvirtual CONNECT (about 225 MB) from \`web.realvirtual.io\`, verifies its SHA-256 checksum, and opens your browser with \`${customerModel}\`.\n\n` +
    `The preparation reports its stages, shows the CONNECT download progress in MB, and the browser only opens once the viewer actually answers. On a first start, the dependency installation and the download each take several minutes; as long as steps or progress keep appearing, it is working. If progress stops entirely, read [If the start hangs while installing the dependencies](#if-the-start-hangs-while-installing-the-dependencies) in the reference section.\n\n` +
    `### Licence activation\n\n` +
    // Two truths, and which one applies is decided by the channel, not by taste:
    // a shared repository carries no licence key (plan-434 §2.7), so promising a
    // pre-filled dialog there would send the reader looking for something that
    // is deliberately not in their workspace.
    (delivery.sharedRepo
      ? `On the first start, the activation dialog appears. Enter your licence key on first start - realvirtual sends it to you separately, it is not part of this repository - then click **Activate** and accept the Terms once. Activation needs Internet access to the realvirtual portal. Without activation, the viewer still runs, but CONNECT functions are limited.\n\n`
      : `On the first start, the activation dialog appears with your licence key already filled in. Click **Activate** and accept the Terms once. Activation needs Internet access to the realvirtual portal. Without activation, the viewer still runs, but CONNECT functions are limited.\n\n`) +
    `## Daily operation\n\n` +
    `### One address, whichever way the workspace runs\n\n` +
    `realvirtual CONNECT is the only thing you start. It works out how this workspace is set up, starts the development server for you when the sources are present, and serves the Viewer at **http://localhost:5100** either way. Hot reload works there as usual: save a file and the browser updates.\n\n` +
    `To use other ports, pass them to the start script: \`powershell -NoProfile -ExecutionPolicy Bypass -File .\\start.ps1 -ConnectPort 5101 -WebPort 5174\`.\n\n` +
    `The realvirtual CONNECT tray icon shows which mode this instance runs in and which folders it uses, and lets you stop, start or restart the development server from **realvirtual WEB**.\n\n` +
    `### Updates\n\n` +
    `Updates stay in Git: run \`git pull\` in the workspace folder, then start again with the same start script as before. Nothing else is required. Your own changes under \`${projectPath}/\` remain untouched.\n\n` +
    `### After a \`git pull\` that changes the dependencies\n\n` +
    `Run \`setup.ps1\` (Linux: \`setup.sh\`) once. It reinstalls only what changed and records the new state. If you start without doing so, CONNECT reports that the dependencies have moved on and lets you either update or keep working with what you have.\n\n` +
    `## Working with the workspace\n\n` +
    (projectless
      ? `### Create your first project\n\n`
        + `\`projects/\` is yours and starts out empty. A project is a folder in it - \`projects/<your-project>/\` - with \`models/\` for the machine models, \`plugins/\` for project-specific viewer code, and \`docs/\` for project documentation. Nothing outside \`projects/\` is yours to edit; it is replaced by every delivery update.\n\n`
        + `The quickest way to start is in the browser: open the workspace, use the asset editor to import a CAD assembly or a GLB, and save it into a new project folder. Everything you create there stays yours - an update never touches \`projects/\`, in either direction.\n\n`
        + `To set one up by hand, create \`projects/<your-project>/models/\` and put your GLB there, then set \`defaultModel\` in \`realvirtual-web/public/settings.json\` to its bare file name. For project-specific code, add \`projects/<your-project>/plugins/index.ts\` and register your plugins from it, then restart the development server so Vite discovers the new entry point. GLB models are tracked with Git LFS; the delivered \`.gitattributes\` already covers \`projects/*/models/*.glb\`.\n\n`
        + `The [workspace recipes](recipes/README.md) are the canonical, vendor-neutral runbooks for common model, CONNECT, historian, plugin, troubleshooting, and deployment tasks. They can be followed by a person or any AI assistant.\n\n`
      : ``) +
      (projectless ? `` : `Your editable files are under \`${projectPath}/\`: \`models/\` contains the machine models, \`plugins/\` contains project-specific viewer code, and \`docs/\` contains project documentation. Edit only this project directory; everything outside it - \`realvirtual-web/\`, \`realvirtual-web-pro/\`, \`connect/\` - is replaced by every delivery update. See \`CONTRIBUTING.md\` before making changes, and "Receiving an update" below for what an update does inside your project directory.\n\n` +
      `The [workspace recipes](recipes/README.md) are the canonical, vendor-neutral runbooks for common model, CONNECT, historian, plugin, troubleshooting, and deployment tasks. They can be followed by a person or any AI assistant.\n\n` +
      `### Use your own machine model\n\n` +
      `Export the machine as a GLB file from Unity with the GLB export in realvirtual Professional, then place it in \`${projectPath}/models/\`. If the new file has the same name as the existing model, no configuration change is required. If it has a different name, update \`defaultModel\` in \`realvirtual-web/public/settings.json\`. GLB models are tracked with Git LFS.\n\n` +
      `### Custom development\n\n` +
      `Create project-specific Viewer code only in \`${projectPath}/plugins/\`. Add a plugin file there, bind the document's PLUGIN slot to it (\`documents[].scriptRef\`), and compile it with \`npm run build:project-scripts -- ../${projectPath}\` from \`realvirtual-web/\`. See [Extending realvirtual WEB](realvirtual-web/doc-extending-webviewer.md) and [Scripting](realvirtual-web/doc-scripting.md). Before opening a pull request, run \`npx tsc --noEmit\` and \`npm run build\` from \`realvirtual-web/\`.\n\n`) +
    `### AI-assisted development (optional)\n\n` +
    `The workspace includes \`CLAUDE.md\` and \`AGENTS.md\`, assistant adapters in \`.claude/commands/\` (Claude Code) and \`.agents/skills/\` (Codex and other tools that read Agent Skills), and the MCP endpoint of realvirtual CONNECT. If you start Claude Code, Codex, or another MCP-capable assistant in the workspace folder, it can inspect and modify the running scene through the \`web_*\` MCP tools; [Set up realvirtual CONNECT and the AI connection](recipes/connect-setup.md) registers it. This requires your own subscription with the respective provider; realvirtual supplies the integration, not an assistant licence.\n\n` +
    // The delivery channel, stated once and differently for the two relationships (§2.2).
    // A development customer develops WITH us and submits through review; a standard
    // customer receives the product read-only and versions their own work themselves.
    // Telling a standard customer to open a pull request would send them at a repository
    // they have read access to.
    (projectless
      ? `### How you receive this workspace\n\n`
        + `This repository is **read-only for you**: realvirtual publishes the product into it, and you take updates with \`git pull\`. There is no pull request to open here and no review step - nothing you write is expected to travel back to us.\n\n`
        + `Your own work is versioned on your side. Keep your projects under \`projects/\` in this clone and commit them to your own branch, remote, or backup as your organisation prefers; \`projects/\` is never touched by an update, in either direction. If you want us to look at something, send it to [professional@realvirtual.io](mailto:professional@realvirtual.io).\n\n`
      : `### Submit changes\n\n`
        + `Create a branch, commit your changes, and open a pull request in this repository. realvirtual reviews the pull request. See \`CONTRIBUTING.md\` for details.\n\n`) +
    `### Receiving an update\n\n` +
    // The whole delivery contract, in one sentence and two rules. It used to be a
    // three-zone table plus a conflict-sidecar procedure; the zones are gone
    // (plan-738) and so is everything a customer had to learn about them.
    `**We deliver the application; your projects are yours.**\n\n` +
    `An update arrives as a commit pushed to this repository by realvirtual. Take it with \`git pull\`. It replaces everything OUTSIDE \`projects/\` - \`realvirtual-web/\`, \`realvirtual-web-pro/\`, the scripts and the manifests - and it writes nothing inside \`projects/\`. There is no file-by-file merge, no conflict file to resolve, and no report to read: the boundary is a folder, and Git does the rest.\n\n` +
    `Two rules make that safe:\n\n` +
    `1. **Commit your work before you pull.** Anything you have committed is protected by Git itself - an update lands as an ordinary commit and cannot silently overwrite committed work under \`projects/\`. Uncommitted edits outside \`projects/\` have no such protection.\n` +
    `2. **We never force-push this branch.** The history you have keeps growing; it is never rewritten under you. The core is ours to replace, \`projects/\` is yours to keep.\n\n` +
    `Do not edit anything outside \`projects/\`: those files are replaced in full at every update, so changes there are lost. Anything you want to survive an update belongs in a project under \`projects/\`.\n\n` +
    (projectless
      ? `\`realvirtual-web/public/project.json\` is one of those replaced files. It is generated by realvirtual and is the empty starting point of your own deploy-root project, so do not keep your own documents in it.\n\n`
      : `\`${projectPath}/\` is the project we develop together. It arrives once, with your first delivery. After that an update does not touch it - not \`models/\`, not \`docs/\`, not \`plugins/\`, not \`scenes/\` or \`settings/\`. If you edit a file of ours in there, it stays edited.\n\n`
        + `**When we need to send you a new version of that project**, we say so first. That delivery replaces the named project folder with our current state exactly - files we no longer ship are removed, and anything you changed in it is overwritten. It is never automatic: we run it deliberately, and it lists every file of yours it would replace or delete before it does anything. Commit your work, and tell us if you want to keep something from that folder.\n\n`) +
    // The demo folder, for BOTH relationships. Every customer channel receives it
    // (`copyDemoRealvirtualFolder` runs whenever `includePublicDemoContent` is false), but this
    // paragraph used to be inside the projectless branch only — so a development customer was
    // handed a vendor folder in their own territory that no delivered document explained. It is
    // one of the four places that must agree on the seed-once rule (plan-739 F5); the other
    // three are demo.knowledge.md inside the folder, the copyDemoRealvirtualFolder docstring
    // and the core CLAUDE.md.
    `\`projects/demo-realvirtual/\` is the realvirtual demo project. It arrives once, with your first delivery, and after that it is treated exactly like any other folder under \`projects/\`: yours to open, edit and break, and never overwritten by an update.\n\n` +
    `## Reference\n\n` +
    `### Features\n\n` +
    `Every delivery includes the AGPL core (${coreCapabilities(catalog).length} capabilities: ${coreCapabilityProse(catalog)}). The categories below add to that core; they do not replace it.\n\n` +
    `**Licensed features** - tier-gated commercial and restricted features, enabled per your licence:\n\n` +
    `${licensedBlock}\n\n` +
    (projectless
      ? `**Your project** - anything you create under \`projects/\`. That folder is empty in a standard delivery and is never touched by an update; see [Create your first project](#create-your-first-project).\n\n`
      : `**Your project** - your own code under \`${projectPath}/plugins/\`, developed together with realvirtual:\n\n`
        + `${projectBlock}\n\n`) +
    `See [FEATURES.md](FEATURES.md) for the detailed feature matrix and tier assignment.\n\n` +
    `### Editions\n\n` +
    `- **Community:** \`realvirtual-web/\` is the AGPL-licensed core, using the same licence and codebase as the public Community version. Release schedules are independent, so the public Community version can be newer or older than this delivered snapshot. For this delivery, \`delivery-manifest.json\` is authoritative for the version, commit, and changeset.\n` +
    `- **Professional/Commercial:** Additional commercial extensions in \`realvirtual-web-pro/\`. Their use requires a commercial licence.\n` +
    (projectless
      ? `- **Your own projects:** Everything below \`projects/\`. It is yours; realvirtual neither delivers nor modifies anything in that folder.\n\n`
      : `- **Customer-specific development:** All code below \`${projectPath}/\`. It is developed together with realvirtual; ownership and usage rights are governed by the customer contract.\n\n`) +
    `### Your private workspace\n\n` +
    `This repository is a private repository in your organisation on \`git.realvirtual.io\`. Access is limited to invited accounts in your organisation, sign-in is required, and there is no anonymous read access. Other customers use separate organisations and cannot access this repository.\n\n` +
    `realvirtual operates the server on its own infrastructure in the EU, in a Hetzner data centre in Helsinki, rather than on US cloud services. Machine geometry, documentation, and project-specific code are stored in this private repository.\n\n` +
    `Each user receives an individual account. Two-factor authentication (2FA) is recommended. Access is assigned per person and can be revoked individually.\n\n` +
    (hasDiagnosis
      ? `The optional AI diagnosis in realvirtual CONNECT sends the current question and relevant excerpts from the documentation to an EU-hosted AI endpoint for processing. To avoid this processing, disable the diagnosis function by setting \`Diagnosis.Enabled=false\` in \`connect/project-config.json\`. All other workspace functions - the viewer, simulation, and models - run locally.\n\n`
      : `This delivery contains no AI diagnosis package, so nothing in this workspace sends questions or documentation to an AI endpoint. The viewer, simulation, and models run locally.\n\n`) +
    `### Appliance (optional)\n\n` +
    `For a machine that has to carry its own HMI at the plant, realvirtual can deliver an **appliance**: one dedicated box in the plant network that serves the HMI, the project Git repository, the recorded signal history and the realvirtual CONNECT gateway from a single secured address, without Internet access. It is optional, it is separate from this workspace, and this workspace stays where the project is developed. Backup and restore do not exist yet, so protect the box at the virtual-machine or disk level. If it is part of your delivery, the \`appliance/\` folder ships with the workspace and [Set up the appliance](recipes/setup-appliance.md) is the runbook; if the folder is not there and you need it, ask [professional@realvirtual.io](mailto:professional@realvirtual.io).\n\n` +
    `### Updating realvirtual CONNECT\n\n` +
    `The newest stable release is always at the same two addresses. They are overwritten by every release, so they never need to be looked up again:\n\n` +
    `| What | Address |\n` +
    `| --- | --- |\n` +
    `| The program itself | \`https://web.realvirtual.io/download/realvirtual-Connect.exe\` |\n` +
    `| Its version and checksum | \`https://web.realvirtual.io/download/connect-latest.json\` |\n\n` +
    `There are three ways to take it, and none of them needs the Viewer or the development server to be running:\n\n` +
    `1. **From the workspace, no browser needed.** Run \`powershell -NoProfile -ExecutionPolicy Bypass -File .\\setup.ps1\` (Linux: \`./setup.sh\`) after a \`git pull\`, or fetch CONNECT alone with \`node tools/get-connect.mjs --latest\`. This reads the published version, downloads it, verifies its SHA-256 checksum, replaces \`tools/connect/realvirtual-Connect.exe\` atomically and records the new version in \`connect.lock.json\`. Nothing is replaced unless the checksum matches, so an interrupted download cannot leave a broken binary behind.\n` +
    `2. **From inside CONNECT.** Open the CONNECT options window in the Viewer. If a newer build is published it is offered by name, and confirming it replaces the program file and restarts. This is the same operation as above and also carries \`connect.lock.json\` along, but it needs the Viewer open, which is why it is the second option here.\n` +
    `3. **By hand.** Download the address in the table above and replace \`tools/connect/realvirtual-Connect.exe\` with it while CONNECT is not running. Use this if the machine has no route for the automated download.\n\n` +
    `CONNECT never updates itself unattended: it downloads nothing before a confirmation naming a specific build, and it does not check on startup whether a newer version exists. An update is always something you asked for, so a workspace keeps behaving exactly as it did yesterday until you decide otherwise.\n\n` +
    `Your project files are untouched by all three routes. Only the program file under \`tools/connect/\` changes.\n\n` +
    `### Going back to an earlier realvirtual CONNECT\n\n` +
    `If a new CONNECT version misbehaves, pin an earlier one instead of waiting for a fix:\n\n` +
    `1. Open \`connect.lock.json\` in the workspace root and set \`version\`, \`url\` and \`sha256\` to the earlier release. Ask [professional@realvirtual.io](mailto:professional@realvirtual.io) for the values if you do not have them.\n` +
    `2. Delete \`tools/connect/\` so the old binary is fetched again.\n` +
    `3. Fetch the pinned version: \`node tools/get-connect.mjs .\` (without \`--latest\`). Do not run \`setup.ps1\` / \`setup.sh\` for this step: the preparation always fetches the latest published version and would overwrite the pin.\n\n` +
    `Start the workspace as usual afterwards. A CONNECT that predates the built-in launcher cannot start the development server itself; the start script notices that and starts it separately, so the Viewer works either way.\n\n` +
    `### If the start hangs while installing the dependencies\n\n` +
    `The dependency installation writes about 73000 files and normally fetches around 700 packages from the public npm registry. Behind a company proxy, a TLS-inspecting gateway, or an on-access virus scanner this is the step that can stall for a very long time without any error message.\n\n` +
    `This workspace therefore ships a **dependency archive**: one file, verified by SHA-256, that replaces the whole registry download. The start script uses it automatically when \`dependencies.lock.json\` is present, and only falls back to \`npm ci\` if the archive is unavailable.\n\n` +
    `For a fully offline installation, or when the download itself is blocked, do it by hand:\n\n` +
    `1. Open \`dependencies.lock.json\` in the workspace root and copy the \`url\`.\n` +
    `2. Download that file on any machine with internet access, for example in a browser.\n` +
    `3. Put it, unrenamed, next to \`start.ps1\` in the workspace root.\n` +
    `4. Start the workspace again. The archive is verified against the \`sha256\` from \`dependencies.lock.json\` and unpacked into \`realvirtual-web/node_modules\`; nothing is fetched from the network.\n\n` +
    `The archive belongs to exactly one \`package-lock.json\` and one operating system, both recorded in \`dependencies.lock.json\`. After an update that changes the dependencies, the file name changes with it, so download the new one named in the updated \`dependencies.lock.json\`.\n\n` +
    `If your virus scanner is the bottleneck rather than the network, ask your IT department for a scan exclusion for the workspace folder. That single change usually turns a start of many minutes into one of a few.\n\n` +
    `### Software bill of materials (SBOM)\n\n` +
    `Every delivery carries a CycloneDX software bill of materials for the packages it installs, generated from the delivered lockfiles: \`${WORKSPACE_SBOM_FILES.core}\` for \`realvirtual-web/\` and \`${WORKSPACE_SBOM_FILES.private}\` for \`realvirtual-web-pro/\`. Both list the runtime dependencies only (no development tooling) with their exact versions, so a security scanner or your security team can check them without installing anything. They are regenerated with every delivery update.\n\n` +
    `## Troubleshooting\n\n` +
    `| Problem | Solution |\n` +
    `| --- | --- |\n` +
    `| \`npm\` or \`node\` is not recognized as a command | Node.js ${REQUIRED_NODE_MAJOR} LTS is not installed, or the terminal still uses the old PATH. Install it from [nodejs.org](https://nodejs.org/), then open a new terminal - in an IDE, restart the IDE - and check \`node --version\`. |\n` +
    `| \`start.ps1\` is not found | You are inside a subfolder. The start script is in the repository root, next to \`realvirtual-web/\`. Run \`cd ..\` until \`dir\` (Windows) or \`ls\` (Linux/macOS) shows \`start.ps1\`. |\n` +
    `| Company proxy or custom certificate authority | Set \`NODE_EXTRA_CA_CERTS\` to your corporate CA bundle before running npm. Do not disable TLS verification. |\n` +
    (hasDiagnosis
      ? `| \`connect/rag.zip\` is only a few KB | Git LFS was missing during the clone. Run \`git lfs install && git lfs pull\`. |\n`
      : `| A model file is only a few KB | Git LFS was missing during the clone. Run \`git lfs install && git lfs pull\`. |\n`) +
    `| Web or CONNECT port is already in use | On Windows, choose other ports with \`powershell -NoProfile -ExecutionPolicy Bypass -File .\\start.ps1 -WebPort 5174 -ConnectPort 5101\`. |\n` +
    `| "realvirtual CONNECT is already running for a different workspace" | Another workspace holds the CONNECT port. End it from its tray icon, or start this one on other ports as in the previous row. Starting a second instance on the same port would not work: the first one owns it. |\n` +
    `| The Viewer is empty and the tray says the development server failed | Open the tray icon, **realvirtual WEB > Show dev server log**. If it reports changed dependencies, run \`setup.ps1\` once. |\n` +
    `| CONNECT download fails | Ask your IT team to allow the firewall/proxy connection to \`web.realvirtual.io\`. |\n` +
    `| You still need help | Contact [professional@realvirtual.io](mailto:professional@realvirtual.io). |\n`;
}

//! Writes vendor-neutral workspace runbooks for people and AI assistants.
function writeWorkspaceRecipes(root, projectKey, model, coreRoot) {
  const recipesRoot = join(root, 'recipes');
  const customerModel = model || '<your-model>.glb';
  const modelStem = customerModel.replace(/\.glb$/i, '');
  // The projectless (standard) delivery has no `projects/<key>` folder to point
  // at. Two consequences, and both matter:
  //   - the placeholder path is written as CODE, never as a Markdown link — a
  //     link would resolve to a folder that does not exist and
  //     assertNoBrokenDocLinks would (correctly) abort the delivery;
  //   - `projectKey` itself is only ever interpolated through `projectPath`.
  const projectless = !projectKey;
  const projectPath = projectless ? 'projects/<your-project>' : `projects/${projectKey}`;
  // Names the project in prose (bucket names, CLI arguments). A generic word
  // reads better than a fake key in a command the reader has to adapt anyway.
  const projectArg = projectless ? '<your-project>' : projectKey;
  //! A link into the customer's project tree, degraded to code text when there is no
  //! project. It supplies its own article, because "the <link>" and "the `path`" do
  //! not both read well — the caller writes "Copy it into ${projectDirLink(…)}".
  const projectDirLink = (label, relative) => (projectless
    ? `\`${projectPath}/${relative}\``
    : `the [${label}](../${projectPath}/${relative})`);
  mkdirSync(recipesRoot, { recursive: true });

  for (const name of STATIC_CORE_RECIPES) {
    const source = join(coreRoot, 'recipes', name);
    if (!existsSync(source)) throw new Error(`Static recipe missing from the core repo: ${source}`);
    copyFileSync(source, join(recipesRoot, name));
  }

  const recipes = {
    'README.md': `# Workspace recipes\n\n` +
      `These runbooks are the canonical instructions for recurring workspace tasks. Follow them directly with a person or any AI assistant; tool-specific slash commands are only short adapters.\n\n` +
      `## Recommended order\n\n` +
      `1. [Replace the machine model](replace-machine-model.md) - put the exported GLB for ${deliveryName(projectKey)} in the correct location and verify its scale, axes, and startup view.\n` +
      `2. [Kinematize and materialize a CAD import](kinematize-cad-import.md) - turn a raw STEP, JT, or GLB assembly into a named, grouped, materialized asset whose axes are proven to move.\n` +
      `3. [Connect live signals](connect-live-signals.md) - bind the GLB's \`rv_extras\` signals to realvirtual CONNECT with the correct PLC direction.\n` +
      `4. [Set up the InfluxDB historian](setup-influxdb-historian.md) - install customer-owned InfluxDB OSS v2, provision project buckets and a scoped token, configure CONNECT, and verify recorded data.\n` +
      `5. [Create a custom plugin](create-custom-plugin.md) - add customer-owned behavior with a minimal, disposable plugin lifecycle.\n` +
      `6. [Troubleshoot the runtime](troubleshoot-runtime.md) - isolate failures from asset path through browser, WebSocket, CONNECT, and proxy.\n` +
      `7. [Deploy the production web app](deploy-production-web.md) - publish the static build with correct routing, WebSocket, security, and cache controls.\n` +
      `8. [Set up the appliance](setup-appliance.md) - install the optional on-premise box that serves the HMI, the project Git repository, the signal history, and the gateway from one secured address in the plant network.\n` + AGENT_RECIPE_INDEX,

    'replace-machine-model.md': `# Replace the machine model\n\n` +
      `## Goal and outcome\n\nReplace the current \`${customerModel}\` model for project \`${projectArg}\` with a GLB exported from Unity. The result loads in the development server with the intended axes, units, and startup camera and without browser console errors.\n\n` +
      `## When to use\n\nUse this recipe after changing the machine in Unity or when introducing a different customer model.\n\n` +
      `## Prerequisites\n\n- realvirtual Professional in Unity with GLB export available.\n- Git and Git LFS installed; run \`git lfs install\` once per computer.\n- A clean export that includes the required realvirtual metadata.\n\n` +
      `## Steps\n\n1. In Unity, export the machine with the realvirtual Professional GLB export.\n2. Copy the GLB into ${projectDirLink('project directory', '')} - any location inside the project works; the library lists every GLB the project contains. The generated \`.gitattributes\` tracks \`projects/**/*.glb\` with Git LFS.\n3. To replace \`${customerModel}\` without a configuration change, keep exactly the same filename.\n4. If the filename changes, set \`defaultModel\` to the new bare filename in [settings.json](../realvirtual-web/public/settings.json); do not add a directory prefix.\n5. Start the workspace with \`start.ps1\` (Linux: \`./start.sh\`) and open http://localhost:5100. Hard-reload the browser and confirm that the requested GLB, rather than a cached previous file, loads.\n6. Check the machine's X/Y/Z orientation, physical scale and units, and the initial camera framing. Correct the Unity export or startup-camera data if any of them are wrong.\n7. Review \`git status\` and confirm that the GLB is handled by Git LFS before committing it.\n\n` +
      `## Acceptance criteria\n\n- The model loads in the development server without browser console errors.\n- Axes, units, scale, and the startup camera are correct.\n- Git LFS tracks the GLB, and \`defaultModel\` is the bare filename of the delivered model.\n\n` +
      `## Rollback\n\nRestore the previous tracked file with \`git checkout -- <path-to-the-glb-in-your-project>\`. If you changed \`defaultModel\`, also restore \`realvirtual-web/public/settings.json\`, then restart the development server.\n\n` +
      `## Common problems\n\n- **404 for the GLB:** the filename or \`defaultModel\` does not match, including letter case.\n- **Only a small text pointer is present:** run \`git lfs pull\`.\n- **Wrong size or orientation:** fix the Unity unit/axis export settings and export again.\n- **Old geometry remains:** hard-reload and verify the requested model URL in the browser Network panel.\n\n` +
      `## Security and version notes\n\nA GLB shipped to an authorized browser user can be downloaded by that user. Do not include geometry or metadata that the recipient is not permitted to receive. Version meaningful model changes in Git; for deployments that cache models, prefer a new filename when cache invalidation must be explicit.\n\n` +
      `## Further reading\n\n- [Unity-to-WEB workflow](../realvirtual-web/doc-unity-to-web.md)\n- [realvirtual WEB overview](../realvirtual-web/doc-webviewer.md)\n`,

    'connect-live-signals.md': `# Connect live signals\n\n` +
      `## Goal and outcome\n\nConnect the signals embedded in \`${customerModel}\` to realvirtual CONNECT so live PLC values flow in the intended direction.\n\n` +
      `## When to use\n\nUse this recipe when commissioning a model against CONNECT, a PLC, or another configured realtime source.\n\n` +
      `## Prerequisites\n\n- The model loads locally and contains exported signal names in \`rv_extras\`.\n- The workspace's pinned CONNECT binary is installed by the start script.\n- Network and PLC access have been approved by the customer's IT/OT owners.\n\n` +
      `## Steps\n\n1. Start the workspace with [start.ps1](../start.ps1) on Windows. For a manual CONNECT start, run the workspace-local CONNECT binary with \`--project-root <workspace-root>\`; do not rely on a globally installed CLI.\n2. Open the model and inspect its exported \`rv_extras\` signal names. Use those exact names, including case, in CONNECT and PLC mappings.\n3. Apply the PLC direction convention: **PLC Outputs -> the Viewer reads**; **PLC Inputs -> the Viewer writes**.\n4. Open the Viewer ConnectPanel and verify that the gateway is reachable and the expected connection is selected.\n5. Set safe test values from the owning side of each signal. Confirm the value and type in the ConnectPanel or debug signal view, then confirm the visible machine response.\n6. Test at least one signal in each direction when the project supports both. Return all test values to a safe state.\n\n` +
      `## Acceptance criteria\n\n- The ConnectPanel reports a healthy connection.\n- Signal names, data types, and directions match \`rv_extras\`.\n- Safe test values reach the intended endpoint and produce the expected Viewer response.\n\n` +
      `## Rollback\n\nStop CONNECT or disconnect in the ConnectPanel, restore the previous CONNECT/PLC mapping, and return test signals to their documented safe values.\n\n` +
      `## Common problems\n\n- **Name mismatch:** compare exact GLB \`rv_extras\` names, including case and hierarchy.\n- **Type mismatch:** align Boolean, numeric, and string types on both sides.\n- **Wrong direction:** re-check PLC Output/Viewer-read and PLC Input/Viewer-write ownership.\n- **Gateway unreachable:** verify CONNECT is running, the configured URL/port is correct, and firewall or proxy rules allow the route.\n\n` +
      `## Security and version notes\n\nUse only approved test values and change-control procedures on live equipment. Do not expose CONNECT or PLC ports directly to the public Internet; use the customer-approved reverse proxy, VPN, or DMZ design. Keep the workspace's pinned CONNECT version unless an update is explicitly tested.\n\n` +
      `## Further reading\n\n- [Industrial interfaces and signal flow](../realvirtual-web/doc-webviewer-interface.md)\n- [Signal architecture](../realvirtual-web/doc-signal-architecture.md)\n`,

    'setup-influxdb-historian.md': `# Set up the InfluxDB historian\n\n` +
      `## Goal and outcome\n\nInstall a customer-owned InfluxDB OSS v2 instance, create isolated resources for project \`${projectArg}\`, connect realvirtual CONNECT with a least-privilege token, and prove that selected signal history appears in the Viewer.\n\n` +
      `CONNECT derives the bucket names from the project. There is no free-form Bucket field: project \`${projectArg}\` uses \`${projectArg}_raw\`, \`${projectArg}_1m\`, and \`${projectArg}_1h\`.\n\n` +
      `## When to use\n\nUse this recipe when a customer wants persistent signal trends on infrastructure they operate. It applies to local machines, an OT server, a customer VM, or a customer-approved private cloud. It does not depend on realvirtual infrastructure.\n\n` +
      `## Prerequisites\n\n- An x64 Windows or Linux host with persistent storage and an approved backup location.\n- Network approval between CONNECT and TCP port 8086 on the InfluxDB host. Do not expose port 8086 to the public Internet.\n- An InfluxDB OSS v2 operator token for one-time provisioning. Store it outside this Git workspace.\n- Node.js 18 or newer for the supplied provisioning helper.\n- A running workspace and at least one CONNECT signal that can be safely marked for recording.\n\n` +
      `## 1. Install InfluxDB OSS v2\n\n` +
      `Choose one customer-approved installation method. Record the exact InfluxDB v2 version in the deployment record and test upgrades before applying them.\n\n` +
      `### Docker or Docker Compose (recommended)\n\n` +
      `Use the official \`influxdb:2\` image or an explicitly approved v2 patch tag. Do not use \`latest\`, because it is not a stable promise of the v2 product line. Persist both \`/var/lib/influxdb2\` and \`/etc/influxdb2\`. Use Docker secrets for the initial username, password, and operator token; do not commit them to this repository.\n\n` +
      `In an IT-managed deployment folder outside this Git workspace, create three one-line secret files and the following \`compose.yaml\`. Replace \`<customer-org>\` and \`<secure-directory>\`; the secure directory must not be inside a Git checkout:\n\n` +
      `\`\`\`yaml\nservices:\n  influxdb:\n    image: influxdb:2\n    restart: unless-stopped\n    ports:\n      - "127.0.0.1:8086:8086"\n    volumes:\n      - influxdb-data:/var/lib/influxdb2\n      - influxdb-config:/etc/influxdb2\n    environment:\n      DOCKER_INFLUXDB_INIT_MODE: setup\n      DOCKER_INFLUXDB_INIT_USERNAME_FILE: /run/secrets/admin-user\n      DOCKER_INFLUXDB_INIT_PASSWORD_FILE: /run/secrets/admin-password\n      DOCKER_INFLUXDB_INIT_ADMIN_TOKEN_FILE: /run/secrets/operator-token\n      DOCKER_INFLUXDB_INIT_ORG: <customer-org>\n      DOCKER_INFLUXDB_INIT_BUCKET: bootstrap\n    secrets:\n      - admin-user\n      - admin-password\n      - operator-token\n    healthcheck:\n      test: ["CMD", "influx", "ping", "--host", "http://localhost:8086"]\n      interval: 10s\n      timeout: 5s\n      retries: 10\nsecrets:\n  admin-user:\n    file: <secure-directory>/influx-admin-user.txt\n  admin-password:\n    file: <secure-directory>/influx-admin-password.txt\n  operator-token:\n    file: <secure-directory>/influx-operator-token.txt\nvolumes:\n  influxdb-data:\n  influxdb-config:\n\`\`\`\n\n` +
      `Start and inspect it with \`docker compose up -d\` and \`docker compose ps\`. The \`bootstrap\` bucket only completes first-time setup; the helper below creates the historian buckets.\n\n` +
      `Bind \`127.0.0.1:8086:8086\` when CONNECT runs on the same host. If CONNECT runs on another host, bind only an approved LAN/VLAN address and restrict TCP 8086 at the firewall to the CONNECT host. Start the service, then verify \`http://<influx-host>:8086/health\` from the CONNECT network.\n\n` +
      `Official setup reference: [Install InfluxDB v2 with Docker Compose](https://docs.influxdata.com/influxdb/v2/install/use-docker-compose/).\n\n` +
      `### Windows binary\n\n` +
      `Download the current approved InfluxDB OSS v2 Windows AMD64 archive and its signature from InfluxData, verify the signature, extract it under \`C:\\Program Files\\InfluxData\\\`, and start \`influxd\` from that folder. Complete the initial setup at \`http://localhost:8086\`. For unattended production, register it with the customer-approved Windows service manager and run it under a dedicated low-privilege service account. Allow only the required private-network firewall scope.\n\n` +
      `\`\`\`powershell\nExpand-Archive .\\influxdb2-<version>-windows_amd64.zip -DestinationPath 'C:\\Program Files\\InfluxData\\'\nSet-Location 'C:\\Program Files\\InfluxData\\influxdb2-<version>-windows_amd64'\n.\\influxd.exe\n\`\`\`\n\n` +
      `Official setup reference: [Install InfluxDB OSS v2](https://docs.influxdata.com/influxdb/v2/install/).\n\n` +
      `## 2. Provision project buckets, tasks, and token\n\n` +
      `The supplied [provisioning helper](../tools/provision-influx.mjs) has no customer, organization, project, URL, or credential defaults. It creates the organization when absent, these fixed-retention buckets, a CONNECT token scoped to write raw data and read all three buckets, and dedicated downsampling tasks:\n\n` +
      `| Bucket | Retention | Purpose |\n| --- | ---: | --- |\n| \`${projectArg}_raw\` | 7 days | Deadband- and interval-filtered CONNECT samples |\n| \`${projectArg}_1m\` | 365 days | One-minute means |\n| \`${projectArg}_1h\` | 3650 days | One-hour means |\n\n` +
      `Run from the workspace root. The operator token is read only from the process environment so it does not appear in the command line:\n\n` +
      `\`\`\`powershell\n$env:RV_INFLUX_ADMIN_TOKEN = '<operator-token-from-secret-vault>'\nnode tools/provision-influx.mjs --url 'http://<influx-host>:8086' --org '<customer-org>' --project '${projectArg}'\nRemove-Item Env:RV_INFLUX_ADMIN_TOKEN\n\`\`\`\n\n` +
      `On Linux or macOS, set the same environment variable only for the command process:\n\n` +
      `\`\`\`bash\nRV_INFLUX_ADMIN_TOKEN='<operator-token-from-secret-vault>' node tools/provision-influx.mjs \\\n  --url 'http://<influx-host>:8086' --org '<customer-org>' --project '${projectArg}'\n\`\`\`\n\n` +
      `Copy the returned \`connectToken\` directly into the CONNECT settings, store it in the customer secret vault, and clear the terminal when required by local policy. Never use the operator token in CONNECT. InfluxDB returns a token value only when it is created. A repeat run keeps existing resources and cannot recover their token. Use \`--rotate-token\` only for an intentional revocation and replacement; update CONNECT immediately afterward.\n\n` +
      `## 3. Configure CONNECT\n\n` +
      `1. Start the workspace and connect the Viewer to its workspace-owned CONNECT gateway.\n2. Open **CONNECT Settings -> Historian (InfluxDB)** in the Viewer.\n3. Enter the exact \`URL\`, \`Org\`, and lowercase \`Project\` used above, paste the returned project-scoped token, enable **Record flagged signals to InfluxDB**, and select **Save**.\n4. Confirm the status changes to **Recording to ${projectArg}_raw**. The token is write-only: CONNECT stores it server-side and never returns it through \`GET /config\`. Leaving the token field empty on a later save keeps the stored token.\n\n` +
      `For unattended configuration, the equivalent CONNECT block is shown below. It belongs to CONNECT's persisted \`connect-config.json\`, not to the browser's \`settings.json\` and not to \`connect/project-config.json\`:\n\n` +
      `\`\`\`json\n{\n  "InfluxDb": {\n    "Enabled": true,\n    "Url": "http://<influx-host>:8086",\n    "Org": "<customer-org>",\n    "Project": "${projectArg}",\n    "Token": "<project-scoped-connect-token>"\n  }\n}\n\`\`\`\n\n` +
      `On Windows the default file is \`C:\\ProgramData\\realvirtual\\CONNECT\\connect-config.json\`; on Linux it is \`$XDG_CONFIG_HOME/realvirtual/CONNECT/connect-config.json\` or \`~/.config/realvirtual/CONNECT/connect-config.json\`. Stop CONNECT before hand-editing the file, preserve all existing top-level fields, make a backup, and restart CONNECT afterward. Prefer the Viewer settings UI for a running gateway.\n\n` +
      `## 4. Select signals and verify data\n\n` +
      `1. In the CONNECT signal list, use the record action on one safe numeric or Boolean signal. Only signals with persisted \`Record: true\` are written. Non-numeric/string signals are skipped.\n2. Change the signal safely or wait for the default unchanged-value heartbeat.\n3. Open \`http://127.0.0.1:5100/history/status\` (adjust the CONNECT host/port) and verify \`enabled: true\`, \`connected: true\`, bucket \`${projectArg}_raw\`, a non-null \`lastWriteUtc\`, and \`authError: false\`. If CONNECT uses an API key, send the same \`X-API-Key\` header rather than placing the key in a URL.\n4. Open the Viewer **Historian** panel, select the recorded signal, choose **1h**, and confirm that samples appear.\n5. Optionally verify in the InfluxDB Data Explorer: measurement \`plc_signals\`, field \`value\`, project tag \`${projectArg}\`, and the exact signal-name tag. Use CONNECT for normal Viewer queries; never put an InfluxDB token in browser code or \`settings.json\`.\n\n` +
      `## Acceptance criteria\n\n- The three project buckets have exactly 7-day, 365-day, and 3650-day retention.\n- CONNECT uses the project-scoped token, reports connected status, and writes only signals with \`Record: true\`.\n- \`lastWriteUtc\` advances and \`droppedPoints\` does not grow during normal operation.\n- The Viewer Historian panel displays the selected signal without a token in browser storage or requests.\n- Firewall, backup, retention, monitoring, and token custody are recorded in the customer deployment documentation.\n\n` +
      `## Retention, disk, and backup\n\n` +
      `Retention limits data lifetime but does not replace capacity planning or backup. Actual disk usage depends on the number of recorded signals, change rate, deadband, compression, and tag values. Measure the volume after a representative production week, project peak growth, keep customer-defined reserve space, and alert before the volume is close to full. Review CONNECT's \`MinIntervalMs\`, \`MaxIntervalMs\`, and \`FloatDeadbandPercent\` only from measured requirements; reducing intervals can multiply write volume.\n\n` +
      `Back up both InfluxDB data and metadata with a customer-approved InfluxDB v2 backup/restore procedure, store backups outside the live volume, encrypt them according to policy, and perform a restore test. Retention deletion in InfluxDB does not delete independent backups; apply the agreed backup-retention and deletion policy separately.\n\n` +
      `## Rollback\n\nDisable **Record flagged signals to InfluxDB** in CONNECT Settings first. Keep the database and scoped token until the rollback decision is confirmed. To revert only CONNECT, restore the previous \`InfluxDb\` block or set \`Enabled\` to \`false\`. Token rotation is not reversible: create a new token and update CONNECT if the old one was revoked. Delete buckets only under an approved data-deletion procedure with backup impact understood.\n\n` +
      `## Common problems\n\n- **Status says auth error:** the token is wrong, revoked, or lacks raw-write/all-bucket-read permission. Run the helper with \`--rotate-token\` only if deliberate rotation is acceptable.\n- **Connected but \`lastWriteUtc\` is null:** no configured signal has \`Record: true\`, the signal has no current numeric/Boolean value, or no initial snapshot reached the writer yet.\n- **Raw data exists but long ranges are empty:** check the two tasks and their last-run error, plus read/write permission on \`_raw\`, \`_1m\`, and \`_1h\`.\n- **Bucket mismatch:** CONNECT lowercases and validates Project, then derives bucket names; there is no separate Bucket setting. Use the exact project returned by the helper.\n- **InfluxDB is reachable locally only:** check the bind address, firewall, routing, TLS certificate, and proxy policy from the CONNECT host.\n- **Disk grows faster than expected:** review the recorded-signal count, change rate, heartbeat, deadband, task health, and retention values before adding capacity.\n\n` +
      `## Security and version notes\n\nKeep the operator token out of CONNECT, Git, shell history, screenshots, support bundles, and browser-visible files. Give CONNECT only the helper-created project token. Prefer TLS when traffic leaves one trusted host; terminate TLS according to customer IT policy. Pin or approve a v2 image/binary version and test backup restore, token provisioning, task execution, CONNECT writes, and Viewer queries before every upgrade.\n\n` +
      `## Further reading\n\n- [InfluxDB OSS v2 installation](https://docs.influxdata.com/influxdb/v2/install/)\n- [InfluxDB v2 HTTP API](https://docs.influxdata.com/influxdb/v2/api/)\n- [Troubleshoot the runtime](troubleshoot-runtime.md)\n`,

    'deploy-production-web.md': `# Deploy the production web app\n\n` +
      `## Two ways, and the short one first\n\nIf the target is a CDN zone (the one realvirtual provisioned for you, or one in your own Bunny account) you do not need the rest of this recipe. From \`realvirtual-web/\`, with the zone credentials in a gitignored \`.env\`:\n\n\`\`\`bash\nnpm run publish:project -- --list\nnpm run publish:project -- --project "<name>" --dry-run\nnpm run publish:project -- --project "<name>"\n\`\`\`\n\nThat builds, stages the project under \`<code>/p/\`, uploads only what changed, removes what the publish no longer contains, purges the cache and prints the URL. [Publishing a project](../realvirtual-web/doc-publishing.md) is the full guide.\n\nEverything below is the other case: hosting the build yourself on customer infrastructure, typically beside CONNECT and behind a reverse proxy.\n\n` +
      `## Goal and outcome\n\nBuild and host the customer-managed static realvirtual WEB application at its real production URL with secure CONNECT communication and predictable caching.\n\n` +
      `## When to use\n\nUse this recipe when customer IT deploys the Viewer to an intranet, DMZ, private cloud, or approved public web host.\n\n` +
      `## Prerequisites\n\n- A tested model and workspace.\n- A customer-owned HTTPS host or reverse proxy configuration.\n- An approved network path from each user's browser to CONNECT.\n- Customer IT/OT approval for authentication, firewall, VPN/DMZ, retention, and monitoring.\n\n` +
      `## Steps\n\n1. From \`realvirtual-web/\`, run \`npm run build\`. Deploy the generated \`dist/\` directory as static content.\n2. If the app is hosted below a URL subpath, set Vite's \`base\` in [vite.config.ts](../realvirtual-web/vite.config.ts) to that public subpath before building. Configure the web server's SPA fallback so unknown application routes return \`index.html\`.\n3. Serve production over HTTPS. An HTTPS page must connect to CONNECT with \`wss://\`, not insecure \`ws://\`. Configure WebSocket Upgrade headers and proxy read/idle timeouts long enough for persistent sessions and reconnects.\n4. Prefer same-origin routing for the static app, REST endpoints, and WebSocket endpoint. If cross-origin routing is required, configure an explicit CORS allowlist and a CSP whose \`connect-src\` permits only the required HTTPS/WSS endpoints.\n5. Protect the REST and WebSocket endpoints with the same authorization boundary as the application. Authentication on only the HTML page is insufficient.\n6. Set short or revalidation-based caching for \`index.html\` and \`settings.json\`. Cache content-hashed assets for a long time with immutable caching. Version GLB filenames when model cache invalidation must be reliable.\n7. Configure correct MIME types for JavaScript, WebAssembly, and GLB files (for example \`text/javascript\`, \`application/wasm\`, and \`model/gltf-binary\`) and enable Brotli or gzip compression where supported. Avoid recompressing already compressed content when it provides no benefit.\n8. Test the real production URL from the same network and browser profile used by operators. Perform a hard reload, open a nested/subpath URL, verify WebSocket reconnect, and verify the user-visible behavior while CONNECT is unavailable and after it returns.\n\n` +
      `## Acceptance criteria\n\n- \`npm run build\` succeeds and the deployed \`dist/\` loads at the real URL.\n- Hard reload and SPA routing work under the configured base/subpath.\n- HTTPS/WSS, authentication, CSP/CORS, and reverse-proxy Upgrade/timeouts behave as intended.\n- The Viewer reconnects after a WebSocket interruption and handles a CONNECT outage without exposing unsafe controls.\n\n` +
      `## Rollback\n\nKeep the previous immutable \`dist/\` release. Switch the web-server release pointer back, restore the previous proxy/configuration revision, purge only the affected entry-point cache, and repeat the production smoke test.\n\n` +
      `## Common problems\n\n- **Blank page under a subpath:** the Vite \`base\` or asset URLs do not match the deployed path.\n- **404 after a hard reload:** the SPA fallback to \`index.html\` is missing.\n- **WebSocket fails behind the proxy:** Upgrade headers, \`wss://\`, authentication forwarding, or timeouts are wrong.\n- **Stale model/settings:** cache rules are too long for mutable files or the GLB filename was reused behind an immutable cache.\n- **Browser reaches the site but not CONNECT:** a public CDN cannot automatically reach an OT network; the user's browser must have a permitted route to CONNECT.\n\n` +
      `## Security and version notes\n\n- **Never put secrets in \`VITE_*\` variables or \`settings.json\`.** Vite values and settings are delivered to the browser and can be read from the bundle or network responses. Keep secrets in a protected server-side component.\n- Do not expose CONNECT or PLC ports directly to the public Internet. Use a customer-approved reverse proxy, VPN, or DMZ and obtain customer IT/OT approval.\n- Authentication must protect REST and WebSocket traffic, not only the HTML page.\n- A public CDN cannot automatically reach an OT network. The user's browser must be able to reach CONNECT through the approved route.\n- A GLB delivered to an authorized user is downloadable by that user; hosting authorization controls access but cannot make delivered geometry non-extractable.\n- Record the delivered workspace/version and the proxy/static-host configuration with each release.\n\n` +
      `## Further reading\n\n- [Workspace settings](../realvirtual-web/public/settings.json)\n- [Runtime debugging](troubleshoot-runtime.md)\n`,

    'create-custom-plugin.md': `# Create a custom plugin\n\n` +
      `## Goal and outcome\n\nAdd customer-owned behavior for \`${modelStem}\` under \`${projectPath}/plugins/\`, with a minimal \`init\`/\`dispose\` lifecycle and a visible result in the Viewer.\n\n` +
      `## When to use\n\nUse this recipe for project-specific UI, behavior, event handling, or visualization that should travel with the customer project.\n\n` +
      `## Prerequisites\n\n- The model loads in the running workspace at http://localhost:5100.\n- Read the plugin lifecycle and model-specific registration sections linked below.\n- Decide what visible, reversible behavior proves that the plugin is active.\n\n` +
      `## Steps\n\n1. Create a TypeScript or TSX plugin file in ${projectDirLink('project plugin directory', 'plugins/')}. Keep the plugin small and give it a unique \`id\`.\n2. Implement the minimum lifecycle: use \`init(viewer, context)\` to register visible UI/behavior or subscriptions, and \`dispose()\` to unregister listeners and release every resource created by the plugin.\n3. Add or update \`${projectPath}/plugins/index.ts\`: list the matching model name \`${modelStem}\`, create the plugin in \`registerModelPlugins\`, and remove it by ID in \`unregisterModelPlugins\`.\n4. Restart the development server. Project plugin entry points are discovered through a Vite auto-discovery glob, so adding or renaming an entry file is not reliably picked up without a restart.\n5. Confirm the plugin's visible UI, marker, or behavior appears only for the intended model and disappears cleanly after model switch/unload.\n6. From \`realvirtual-web/\`, run \`npx tsc --noEmit\`, then \`npm run build\`.\n\n` +
      `## Acceptance criteria\n\n- \`npx tsc --noEmit\` and \`npm run build\` both succeed.\n- The plugin has a visible intended effect for \`${modelStem}\`.\n- Repeated model load/unload does not duplicate UI, listeners, or scene objects.\n\n` +
      `## Rollback\n\nRemove the plugin registration first, restart the development server, then delete the plugin file. Use Git to restore the previous \`${projectPath}/plugins/\` state if necessary.\n\n` +
      `## Common problems\n\n- **Plugin never appears:** restart the dev server and verify the model name exported by \`models\` matches the GLB filename without \`.glb\`.\n- **TypeScript import errors:** use paths relative to the customer workspace layout and follow existing project plugins.\n- **Duplicate behavior after reload:** ensure \`unregisterModelPlugins\` removes the plugin and \`dispose()\` releases subscriptions/resources.\n- **Build passes but nothing is visible:** add a bounded visible acceptance signal such as a UI slot, then verify it in the intended model.\n\n` +
      `## Security and version notes\n\nDo not add AGPL headers to code under \`${projectPath}/\`; customer code is governed by the customer contract. Do not put credentials, tokens, or private endpoints in browser plugin source. Treat plugin API changes as versioned workspace changes and re-run both checks after delivery updates.\n\n` +
      `## Further reading\n\n- [Extending realvirtual WEB](../realvirtual-web/doc-extending-webviewer.md)\n- [Scripting](../realvirtual-web/doc-scripting.md)\n`,

    'troubleshoot-runtime.md': `# Troubleshoot the runtime\n\n` +
      `## Goal and outcome\n\nLocate a runtime failure at the first broken boundary: asset path -> GLB -> browser console -> WebSocket -> CONNECT -> reverse proxy.\n\n` +
      `## When to use\n\nUse this recipe when the model, live data, controls, or production connection does not behave as expected.\n\n` +
      `## Prerequisites\n\n- Reproduce the issue with a timestamp and expected result.\n- Keep browser DevTools available.\n- Know whether the test is local, same-origin production, or cross-origin production.\n\n` +
      `## Steps\n\n1. **Asset path:** check \`defaultModel\` in [settings.json](../realvirtual-web/public/settings.json), then verify the model request URL/status in the browser Network panel.\n2. **GLB:** confirm the response is a real GLB rather than an LFS pointer, login page, or proxy error. Verify that the GLB contains expected \`rv_extras\` names and loads without parser errors.\n3. **Browser console:** reload with DevTools open. Resolve the first relevant error before secondary failures; use \`http://localhost:5100/__api/debug\` for a read-only runtime snapshot (reachable from this machine only).\n4. **WebSocket:** inspect the connection URL, \`ws://\` versus \`wss://\`, handshake status, close code, reconnect behavior, and frames.\n5. **CONNECT:** verify the workspace-owned CONNECT process is healthy, started with \`--project-root <workspace-root>\`, and exposes the expected signals/types/directions.\n6. **Reverse proxy:** if local operation works, inspect DNS/TLS, base/subpath routing, WebSocket Upgrade headers, authorization forwarding, CORS/CSP, and idle/read timeouts.\n7. Re-test one boundary at a time and record the first failing request, error, or status with secrets removed.\n\n` +
      `## Acceptance criteria\n\n- The first failing boundary is identified with reproducible evidence.\n- The fix is verified at that boundary and through the full user flow.\n- Browser console and debug state contain no new relevant errors.\n\n` +
      `## Rollback\n\nRestore the last known-good model, settings, workspace revision, or proxy configuration for the identified boundary. Restart only the workspace-owned processes and repeat the same reproduction.\n\n` +
      `## Common problems\n\n- **Model request returns HTML:** authentication or SPA fallback intercepted the GLB URL.\n- **GLB is only a small text file:** Git LFS content was not pulled.\n- **Mixed-content error:** an HTTPS page attempted \`ws://\`; use \`wss://\`.\n- **Handshake succeeds locally only:** proxy Upgrade/auth/CSP/CORS or the browser-to-OT route is missing.\n- **Signals connect but do not move the model:** check exact name, type, and PLC direction against \`rv_extras\`.\n\n` +
      `## Security and version notes\n\nRemove tokens, customer data, and machine geometry from shared logs or screenshots. Prefer read-only inspection before changing signal values or processes. Record browser, workspace, CONNECT, and proxy versions because behavior can differ between delivered snapshots.\n\n` +
      `## Further reading\n\n- [WEB debugging guide](../realvirtual-web/doc-web-debugging.md)\n- [Industrial interfaces](../realvirtual-web/doc-webviewer-interface.md)\n`,

    // The appliance ships from the commercial tier only, and the recipe generator has no tier
    // input (writeWorkspaceRecipes takes none, and adding one is plan-372 P5, not this change).
    // The recipe therefore states its own precondition in its first sentence instead of being
    // filtered out: a core-tier reader learns in one line that the folder is not part of their
    // delivery, which is more useful than a silently missing runbook.
    'setup-appliance.md': `# Set up the appliance\n\n` +
      `## Goal and outcome\n\nThis recipe requires the \`appliance/\` folder, which ships from the commercial tier. If it is not in your workspace, this recipe does not apply to your delivery; ask realvirtual whether the appliance is part of your contract.\n\n` +
      `Install the appliance on one dedicated box in the plant network so that project \`${projectArg}\` is served from a single secured HTTPS address: the HMI with \`${customerModel}\`, the project Git repository, the recorded signal history, and the realvirtual CONNECT gateway. Any panel PC or tablet on the same network reaches all of it through that one address, without Internet access.\n\n` +
      `**Backup and restore do not exist yet.** The appliance is released for production use; until the backup procedure exists, protect the box at the virtual-machine or disk level and keep this workspace and the installation files so that the box can be rebuilt.\n\n` +
      `## When to use\n\nUse this recipe when the machine has to carry its own HMI at the plant: no Internet, no engineering workstation in the loop, and the project repository plus the signal history stay on customer premises for the life of the machine. Do not use it for a developer workstation; there the normal workspace start scripts are the right tool.\n\n` +
      `## Prerequisites\n\n` +
      `- **A dedicated box** in one of two topologies. **Windows:** Windows 11 22H2 or newer (build 22621 or higher) with hardware virtualization enabled; CONNECT runs natively on Windows and the remaining services run in Docker inside WSL2. Older Windows releases are ruled out, because without WSL2 mirrored networking there is no route at all from a container to the gateway on the host. **Linux:** x64 with root access, systemd, Docker Engine 24 or newer, and Compose v2; everything runs on the same host.\n` +
      `- **A completely clean system.** The installer refuses to continue when it finds an existing WSL distribution, an existing \`.wslconfig\`, or any Docker installation - including an installed but stopped one, and in particular Docker Desktop, which brings its own WSL distributions and its own network configuration. This is deliberate and there is no switch that skips it. Use a dedicated machine, or remove those installations by hand first.\n` +
      `- **A static host address**, or a DHCP reservation you can name on the command line. The address is written into two independent places, so a silent change disables the appliance; the installer stops rather than accept an unreserved lease.\n` +
      `- **Free TCP ports 80, 443, and 5100**, at least 20 GB of free disk, and a correct system clock.\n` +
      `- **Two names that resolve on the operator devices:** the appliance host name, and \`influx.<host>\` as a second name in DNS or in the local hosts file.\n` +
      `- The \`appliance/\` folder from this workspace and the \`dist.zip\` archive produced in step 1.\n` +
      `- Customer IT/OT approval for the network paths, for the certificate route, and for who is given the sign-in.\n\n` +
      `## Steps\n\n` +
      `1. Build the HMI with \`npm run build\` from \`realvirtual-web/\`. Pack the contents of \`dist/\` into \`dist.zip\` with forward slashes as path separators. The files must sit at the archive root without a containing \`dist/\` folder. Move any existing \`dist.zip\` aside first.\n\n` +
      `   In Windows PowerShell 5.1, \`[System.IO.Compression.ZipFile]::CreateFromDirectory\` stores backslashes in entry names, which the installer's \`unzip\` on Linux/WSL rejects. Use this PowerShell script from \`realvirtual-web/\`.\n\n   \`\`\`powershell\n   Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem\n   \$dist = (Resolve-Path .\\dist).Path\n   \$zip = Join-Path (Get-Location) 'dist.zip'\n   \$ar = [IO.Compression.ZipFile]::Open(\$zip, 'Create')\n   foreach (\$f in Get-ChildItem \$dist -Recurse -File) {\n       \$rel = \$f.FullName.Substring(\$dist.Length + 1).Replace([char]92, '/')\n       [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile(\$ar, \$f.FullName, \$rel)\n   }\n   \$ar.Dispose()\n   \`\`\`\n\n   On Linux, run \`cd dist && zip -r ../dist.zip .\` from \`realvirtual-web/\` instead. From \`realvirtual-web/\`, check the archive with \`unzip -t dist.zip\`. It must report "No errors detected".\n\n` +
      `2. Copy the \`appliance/\` folder and \`dist.zip\` to the box, for example to \`C:\\rv-appliance\` on Windows or \`/opt/rv-appliance\` on Linux. Keep the folder together; the scripts expect their neighbours.\n` +
      `3. Run the preflight first. It changes nothing and reports every blocker at once. On Windows: \`powershell -NoProfile -ExecutionPolicy Bypass -File .\\setup-appliance.ps1 -ApplianceHost <host> -Project ${projectArg} -PreflightOnly\`. On Linux: \`sudo ./install.sh --host <host> --project ${projectArg} --preflight-only\`. Clear every finding before continuing.\n` +
      `4. Install. On Windows, from an administrator PowerShell: \`powershell -NoProfile -ExecutionPolicy Bypass -File .\\setup-appliance.ps1 -ApplianceHost <host> -Project ${projectArg} -SeedRelease <path-to-dist.zip>\`. If it ends with exit code 3010, restart the machine and repeat the same call with \`-Resume\` added. On Linux: \`sudo ./install.sh --host <host> --project ${projectArg} --seed-release <path-to-dist.zip>\`. Both routes are repeatable: a second run changes nothing that is already correct, and an existing configuration file with the generated secrets is never overwritten.\n` +
      `5. **Write down the operator password.** The installer prints it once, at the end, and stores it nowhere. There is a second, non-interactive account for the health checks; you do not need it for daily use.\n` +
      `6. Make the operator devices trust the certificate. If the customer has its own certificate authority, install a certificate from that authority instead and skip the rest of this step - then no device needs any change at all. Otherwise take the root certificate from the installer output, a USB stick, or a group policy, compare the fingerprint printed by the installer, and install it per device. The download link in the appliance dashboard is a convenience for a device that already trusts the appliance, not the way to establish that trust. Firefox keeps its own certificate store, and iPadOS additionally requires **Settings > General > About > Certificate Trust Settings**.\n` +
      `7. Publish both names, the appliance host name and \`influx.<host>\`, in the customer DNS or in the hosts files of the operator devices.\n` +
      `8. Verify from a **different** device on the same network: the appliance address must ask for sign-in and then show the HMI; \`/appliance/\` must show the service dashboard with the HMI, Git, history, and gateway tiles; \`/git/\` must show the Git sign-in; \`/connect/health\` must report an ok status; and \`https://influx.<host>/\` must show the InfluxDB user interface.\n` +
      `9. Record in the handover document that the address must stay static, who holds the operator password, which data volumes carry the project repository and the history, and that no backup procedure exists yet.\n\n` +
      `## Acceptance criteria\n\n` +
      `- Every route answers 401 without credentials, measured from another device, including \`/appliance/\`. Anything else means the access protection is not working.\n` +
      `- After a restart of the box, and without anyone signing in to it, the address answers again.\n` +
      `- The dashboard under \`/appliance/\` reports the HMI, Git, history, and gateway as reachable.\n` +
      `- The InfluxDB user interface answers at \`https://influx.<host>/\`.\n` +
      `- Operator devices open the appliance without a certificate warning.\n\n` +
      `## Update later\n\n` +
      `- **HMI** - Repeat step 1 to build and pack a new \`dist.zip\`. Follow the runbook in \`appliance/\` to import it as a new release with the installer. The previous release stays in place, so you can switch back to it.\n` +
      `- **Project** - Commit and push the project folder (\`project.json\` and the GLBs) to the appliance's Git repository under \`/git/\`. No build is needed.\n` +
      `- **CONNECT** - CONNECT updates itself after you confirm a build in the viewer.\n\n` +
      `## Rollback\n\nRun the uninstaller in the appliance folder. By default it removes the services and containers and **keeps the data volumes**, so a later installation finds the project repository, the history, and the certificate authority unchanged. Removing the volumes is a separate, explicit option that requires a typed confirmation. On Windows, the Windows-side parts - the two autostart tasks, the firewall rule, the WSL distribution, and \`.wslconfig\` - are removed in the order given by the runbook inside the appliance folder. Going back to the workstation route needs nothing from the appliance: start the workspace as usual.\n\n` +
      `## Common problems\n\n` +
      `- **The HMI shows 404 while every other route works:** no release was imported. Import the \`dist.zip\` and switch the current release.\n` +
      `- **The InfluxDB user interface is blank or 404 below the appliance address:** that user interface does not work below a subpath, which is why it has its own name. Open \`https://influx.<host>/\` and make sure the name resolves. The health and API routes of InfluxDB remain on the main address.\n` +
      `- **The browser warns about the certificate:** the root certificate is not installed on that device, or on iPadOS it is installed but not yet trusted in Certificate Trust Settings.\n` +
      `- **The installer stops in the preflight:** the system is not clean, the address is not static, or a port is taken. Fix the reported cause; the check cannot be skipped.\n` +
      `- **The appliance was reachable and then stopped being reachable:** check whether the host address changed. Nothing reconciles it, and the failure looks unrelated.\n` +
      `- **Sign-in fails although the password is correct:** credentials were edited by hand. Use the rotation script in the appliance folder, which also recreates the proxy container - a running proxy keeps the values it started with.\n\n` +
      `## Security and version notes\n\n` +
      `- **One authenticated origin, without role separation.** Whoever signs in can do everything the gateway can do, including writing signals. There is no operator role that only reads, and none may be promised to the customer.\n` +
      `- **There is no rate limit on sign-in attempts.** The appliance relies on being inside the plant network behind its firewall rule.\n` +
      `- The gateway port is opened only for the box itself and the container network. Never widen that rule to the local subnet or to any address.\n` +
      `- The operator password exists only on paper after the installation. The machine account and the generated secrets live in a file readable by the administrator only; never copy it into Git, a support bundle, or a screenshot.\n` +
      `- **There is no backup and no restore yet.** If the data volumes are lost, the project repository, the recorded history, and the certificate authority are lost with them - and losing the certificate authority means every operator device has to trust a new one. Until the procedure exists, protect the box at the virtual-machine or disk level.\n` +
      `- Record the appliance version, the container image versions, and the imported release with each installation, and test an update on a rebuildable machine before applying it at a customer site.\n\n` +
      `## Further reading\n\n- [Set up the InfluxDB historian](setup-influxdb-historian.md)\n- [Deploy the production web app](deploy-production-web.md)\n- [Troubleshoot the runtime](troubleshoot-runtime.md)\n`,
  };

  for (const [name, content] of Object.entries({ ...recipes, ...agentRecipes() })) {
    writeFileSync(join(recipesRoot, name), content);
  }
}

function deliveryName(projectKey) {
  return projectKey ? `project \`${projectKey}\`` : 'your project';
}

//! `projectKey === null` is the projectless (standard) delivery: the repository is
//! read-only for the customer, so there is no contribution route to describe and no
//! CLA to state. Saying so is the point — an unchanged PR text would send a customer
//! with read permission at a review process that does not exist for them (§2.2).
//!
//! ## Where the commercial terms live (plan-739 F4)
//!
//! Not in this repository. A `LICENSE-commercial.md` placeholder used to be copied in
//! beside `LICENSE`, and it announced in its own text that it was pending legal review —
//! so the only licence statement a customer could find was one that disclaimed itself.
//! The authority is the signed delivery contract, and this file now says so rather than
//! shipping a second, weaker answer next to it. `LICENSE` (AGPL, for the core) stays: it
//! is a real licence, not a placeholder.
const COMMERCIAL_TERMS_NOTE =
  '## Licence\n\n'
  // Deliberately NOT a Markdown link: `assertNoBrokenDocLinks` checks every relative link in
  // every staged document against the file system, and a generated document must not depend on
  // a core file that a caller could legitimately stage without.
  + 'The core under `realvirtual-web/` is AGPL-3.0; the licence text is `realvirtual-web/LICENSE`.\n\n'
  + 'Everything else in this delivery - the commercial extensions under `realvirtual-web-pro/`, '
  + 'realvirtual CONNECT, and the bundled library - is licensed to you by the **delivery contract '
  + 'signed between your organisation and realvirtual GmbH**. That contract is the only authority '
  + 'on your commercial terms; this repository carries no separate commercial licence file. '
  + 'For a copy of it, or any question about scope, seats or redistribution, contact '
  + '[professional@realvirtual.io](mailto:professional@realvirtual.io).\n';

function generateContributing(projectKey) {
  if (!projectKey) {
    return `# Contributing\n\nThis repository is published by realvirtual and is **read-only for you**. There is no pull request to open here and no review step; take updates with \`git pull\`.\n\n` +
      `Everything under \`projects/\` is yours. Version it on your side - your own branch, remote, or backup - as your organisation prefers; a delivery never reads, changes or removes anything in that folder.\n\n` +
      `If you want realvirtual to look at something you built, or you would like a project developed together with us, contact [professional@realvirtual.io](mailto:professional@realvirtual.io).\n\n` +
      COMMERCIAL_TERMS_NOTE;
  }
  return `# Contributing\n\nCustomer changes belong only in \`projects/${projectKey}/\` and are submitted through a reviewed pull request.\n\n` +
    `By submitting a contribution, you confirm that you may provide it and grant realvirtual GmbH the rights required to maintain, merge, license, and redistribute it as part of the delivered product. This clause is a placeholder pending legal review and must be replaced before the first customer contribution.\n\n` +
    COMMERCIAL_TERMS_NOTE;
}

// plan-363 Phase 6 — setup.ps1/setup.sh prepare, start.ps1/start.sh only start.
//
// The split is the point of the phase. Preparation (Node check, dependency restore, CONNECT
// download) is what a workspace needs after a clone or a `git pull`; starting is what it needs
// every day, and that moved into CONNECT itself. Keeping the preparation in a script named
// `start` would have left a script one no longer needs in order to start - a built-in confusion.
//
// SETUP MUST NEVER START CONNECT. CONNECT points the operator at setup when the dependencies moved
// on, so a setup that started CONNECT would be a loop with a 225 MB download in it.

function generateSetupPowerShell(hasDiagnosis = true) {
  return `# Prepares this workspace: Node check, dependencies, realvirtual CONNECT.\n` +
    `#\n` +
    `# It deliberately starts NOTHING. Use start.ps1 to run the workspace.\n` +
    `# realvirtual CONNECT points here when the dependencies have moved on,\n` +
    `# so a preparation that also started CONNECT would call itself.\n` +
    `$ErrorActionPreference = 'Stop'\n$workspace = Split-Path -Parent $MyInvocation.MyCommand.Path\n` +
    // Preflight: without Node.js the script would fail deep inside `npm ci` with a bare
    // "npm is not recognized" from PowerShell, which tells a first-time user nothing.
    `if (-not (Get-Command node -ErrorAction SilentlyContinue) -or -not (Get-Command npm -ErrorAction SilentlyContinue)) {\n` +
    `  Write-Host 'Node.js ${REQUIRED_NODE_MAJOR} LTS is required to prepare this workspace, but node/npm were not found.'\n` +
    `  Write-Host 'Install it from https://nodejs.org (LTS ${REQUIRED_NODE_MAJOR}, Windows Installer, keep the PATH option enabled),'\n` +
    `  Write-Host 'or run: winget install OpenJS.NodeJS.LTS'\n` +
    `  Write-Host 'Then close this terminal - in an IDE, close the IDE itself - open a new one so PATH is refreshed, and run setup.ps1 again.'\n` +
    `  exit 1\n}\n` +
    `$nodeMajor = [int](((& node --version).Trim()).TrimStart('v').Split('.')[0])\n` +
    `if ($nodeMajor -lt ${REQUIRED_NODE_MAJOR}) {\n` +
    `  Write-Host "Node.js $nodeMajor was found, but this workspace requires version ${REQUIRED_NODE_MAJOR} or newer (see .nvmrc)."\n` +
    `  Write-Host 'Install the current LTS from https://nodejs.org, then open a new terminal and run setup.ps1 again.'\n` +
    `  exit 1\n}\n` +
    `if ($nodeMajor -gt ${REQUIRED_NODE_MAJOR}) { Write-Host "Note: Node.js $nodeMajor is newer than the delivered version ${REQUIRED_NODE_MAJOR}. If the start fails, install Node.js ${REQUIRED_NODE_MAJOR} LTS." }\n` +
    `Write-Host ''\nWrite-Host 'realvirtual WEB workspace - preparation' -ForegroundColor Cyan\n` +
    `Write-Host "[1/3] Node.js $nodeMajor detected."\n` +
    `$core = Join-Path $workspace 'realvirtual-web'\n` +
    // The shared identity and fingerprint rules. Without them the preparation could still install,
    // but it could not record a fingerprint CONNECT recognises - so it says so instead of writing
    // something the other side will read as "changed" on every start.
    `$launcher = Join-Path $workspace 'tools/rv-launcher.ps1'\n` +
    `if (Test-Path $launcher) { . $launcher } else { Write-Host '      Note: tools/rv-launcher.ps1 is missing, so the dependency state cannot be recorded.' }\n` +
    `$fingerprint = if (Get-Command Get-RvDependencyFingerprint -ErrorAction SilentlyContinue) { Get-RvDependencyFingerprint -WebRoot $core } else { $null }\n` +
    `$recorded = if (Get-Command Get-RvRecordedDependencyFingerprint -ErrorAction SilentlyContinue) { Get-RvRecordedDependencyFingerprint -Workspace $workspace } else { $null }\n` +
    `$modules = Join-Path $core 'node_modules'\n` +
    // "Does node_modules exist?" was the old question and it was the wrong one: it says nothing
    // about whether the tree matches the package-lock that arrived with the last `git pull`. The
    // fingerprint is what makes an update actually repairable here.
    `$stale = (Test-Path $modules) -and $fingerprint -and $recorded -and ($recorded -ne $fingerprint)\n` +
    `if ((Test-Path $modules) -and -not $stale) {\n` +
    `  Write-Host '[2/3] Dependencies are up to date.'\n` +
    // A workspace prepared by an older script has no record. Reinstalling ~73000 files on a hunch
    // would be a punishing default; adopting the current state makes the NEXT pull detectable,
    // which is the point of the record.
    `  if ($fingerprint -and -not $recorded -and (Get-Command Set-RvRecordedDependencyFingerprint -ErrorAction SilentlyContinue)) { Set-RvRecordedDependencyFingerprint -Workspace $workspace -Fingerprint $fingerprint }\n` +
    `} else {\n` +
    `  if ($stale) { Write-Host '[2/3] The dependencies changed with the last update - bringing them up to date.' }\n` +
    `  else { Write-Host '[2/3] Installing dependencies. The first run takes several minutes.' }\n` +
    // One verified archive beats ~717 registry requests behind a corporate proxy; npm ci
    // stays the fallback whenever no archive is pinned, reachable, or current.
    `  $restored = $false\n` +
    `  if (Test-Path (Join-Path $workspace 'dependencies.lock.json')) {\n` +
    `    Write-Host '      Restoring the delivered dependency archive instead of downloading from the npm registry.'\n` +
    `    node (Join-Path $workspace 'tools/get-dependencies.mjs') $workspace\n` +
    `    if ($LASTEXITCODE -eq 0) { $restored = $true } else { Write-Host '      Archive not usable, falling back to npm ci.' }\n` +
    `  }\n` +
    `  if (-not $restored) {\n` +
    `    Push-Location $core\n` +
    `    try { npm ci } finally { Pop-Location }\n` +
    `    if ($LASTEXITCODE -ne 0) {\n` +
    `      Write-Host ''\n` +
    `      Write-Host 'The dependencies could not be installed. The messages above say why.' -ForegroundColor Red\n` +
    `      exit 1\n` +
    `    }\n` +
    `  }\n` +
    // ONLY after a restore that worked. Recording it any earlier stamps the old tree as current:
    // the notice disappears, the problem stays, and the next "dev server failed" loses its cause.
    `  if ($fingerprint -and (Get-Command Set-RvRecordedDependencyFingerprint -ErrorAction SilentlyContinue)) { Set-RvRecordedDependencyFingerprint -Workspace $workspace -Fingerprint $fingerprint }\n` +
    `}\n` +
    (hasDiagnosis
      // Git LFS missing during the clone leaves a few-KB pointer file in place of the bundle, and
      // the symptom appears much later as a diagnosis that will not start. Cheap to catch here.
      ? `$rag = Join-Path $workspace 'connect/rag.zip'\n` +
        `if ((Test-Path $rag) -and ((Get-Item $rag).Length -lt 1MB)) {\n` +
        `  Write-Host '      Warning: connect/rag.zip is only a few KB, so Git LFS was missing during the clone.' -ForegroundColor Yellow\n` +
        `  Write-Host '      Run: git lfs install; git lfs pull'\n` +
        `}\n`
      : '') +
    `Write-Host '[3/3] Checking realvirtual CONNECT. The first run downloads about 225 MB.'\n` +
    // --latest resolves the channel manifest instead of trusting the version this repository was
    // pinned to when it was cloned. Without it a clone that is half a year old starts on a
    // half-year-old CONNECT. The cache still short-circuits the download, and connect.lock.json is
    // only rewritten once the bytes verify - see tools/get-connect.mjs.
    `node (Join-Path $workspace 'tools/get-connect.mjs') $workspace --latest\n` +
    `if ($LASTEXITCODE -ne 0) {\n` +
    `  Write-Host ''\n` +
    `  Write-Host 'realvirtual CONNECT could not be provided. The workspace itself is ready.' -ForegroundColor Yellow\n` +
    // The reason is printed by get-connect one line above, and it is not always the network. Naming
    // only the network sent a customer hunting a firewall for a rejected pin URL, which no amount of
    // network access would have fixed. Point at the reason first, then at the two causes it can have.
    `  Write-Host 'The line above says why. A download that never starts is usually the network blocking'\n` +
    `  Write-Host 'web.realvirtual.io; a rejected pin is connect.lock.json in this folder - ask realvirtual'\n` +
    `  Write-Host 'for the current values, or run: node tools/get-connect.mjs . --latest'\n` +
    `  exit 1\n}\n` +
    `Write-Host ''\nWrite-Host 'The workspace is prepared.' -ForegroundColor Green\n` +
    `Write-Host 'Start it with: powershell -NoProfile -ExecutionPolicy Bypass -File .\\start.ps1'\n`;
}

// The shim over setup.ps1 + CONNECT. It is what the generated README documents, and it is also
// what existing shortcuts, older documentation and a year of muscle memory point at.
function generateStartPowerShell() {
  return `# Starts this workspace. A thin shim over two steps that are documented separately:\n` +
    `#   setup.ps1  prepares the workspace (Node, dependencies, realvirtual CONNECT)\n` +
    `#   CONNECT    starts the viewer itself and serves it on the CONNECT port\n` +
    `#\n` +
    `# Kept because shortcuts, older documentation and habit all point at this file. It no longer\n` +
    `# starts a development server of its own: realvirtual CONNECT does that and proxies it, so the\n` +
    `# viewer answers on ONE address whichever way the workspace runs.\n` +
    `param([int]$WebPort = 5173, [int]$ConnectPort = 5100)\n` +
    `$ErrorActionPreference = 'Stop'\n$workspace = Split-Path -Parent $MyInvocation.MyCommand.Path\n` +
    // A separate process with an explicit policy: this file is regularly started by right-clicking
    // "Run with PowerShell", where the machine policy - not ours - decides whether a child script
    // may run at all.
    `& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $workspace 'setup.ps1')\n` +
    `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n` +
    `$launcher = Join-Path $workspace 'tools/rv-launcher.ps1'\n` +
    `if (-not (Test-Path $launcher)) {\n` +
    `  Write-Host 'tools/rv-launcher.ps1 is missing from this workspace, so it cannot be started.' -ForegroundColor Red\n` +
    `  Write-Host 'Run git pull to complete the workspace, then try again.'\n` +
    `  exit 1\n}\n` +
    `. $launcher\n` +
    // Asked before anything is started: a second CONNECT on the same port is ended by the mutex
    // anyway, so the honest outcomes are "bring the running one forward" or "say which other
    // workspace holds the port".
    `$activated = Invoke-RvActivateIfRunning -Workspace $workspace -ConnectPort $ConnectPort\n` +
    `if ($null -ne $activated) { exit $activated }\n` +
    `exit (Start-RvConnectAndOpen -Workspace $workspace -ConnectPort $ConnectPort -WebPort $WebPort)\n`;
}

function generateSetupShell() {
  return `#!/usr/bin/env sh\n` +
    `# Prepares this workspace: Node check, dependencies, realvirtual CONNECT.\n` +
    `# It starts NOTHING - use ./start.sh to run the workspace. realvirtual CONNECT points here when\n` +
    `# the dependencies have moved on, so a preparation that also started CONNECT would call itself.\n` +
    `set -eu\nROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nCORE="$ROOT/realvirtual-web"\n` +
    `if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then\n` +
    `  echo "Node.js ${REQUIRED_NODE_MAJOR} LTS is required to prepare this workspace, but node/npm were not found." >&2\n` +
    `  echo "Install it from https://nodejs.org, or use your package manager or nvm, then open a new terminal and run ./setup.sh again." >&2\n` +
    `  exit 1\nfi\n` +
    `NODE_MAJOR=$(node --version | sed 's/^v//' | cut -d. -f1)\n` +
    `if [ "$NODE_MAJOR" -lt ${REQUIRED_NODE_MAJOR} ]; then\n` +
    `  echo "Node.js $NODE_MAJOR was found, but this workspace requires version ${REQUIRED_NODE_MAJOR} or newer (see .nvmrc)." >&2\n` +
    `  exit 1\nfi\n` +
    `echo "[1/3] Node.js $NODE_MAJOR detected."\n` +
    // The same two file digests the PowerShell library and CONNECT compute. A plain file digest is
    // the one primitive all three languages produce identically, with no encoding or line-ending
    // question in the middle.
    `rv_sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }\n` +
    `rv_fingerprint() {\n` +
    `  [ -f "$CORE/package-lock.json" ] || return 1\n` +
    `  LOCK_PART=$(rv_sha256 "$CORE/package-lock.json" | cut -c1-16)\n` +
    `  NODE_PART=none\n` +
    `  if [ -f "$CORE/.nvmrc" ]; then NODE_PART=$(rv_sha256 "$CORE/.nvmrc" | cut -c1-8)\n` +
    `  elif [ -f "$ROOT/.nvmrc" ]; then NODE_PART=$(rv_sha256 "$ROOT/.nvmrc" | cut -c1-8); fi\n` +
    `  printf '%s:%s' "$LOCK_PART" "$NODE_PART"\n` +
    `}\n` +
    `FINGERPRINT=$(rv_fingerprint || true)\n` +
    `RECORD="$ROOT/.runtime/dependencies.json"\n` +
    `RECORDED=""\n` +
    `[ -f "$RECORD" ] && RECORDED=$(sed -n 's/.*"fingerprint"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p' "$RECORD")\n` +
    `rv_record() {\n` +
    `  [ -n "$FINGERPRINT" ] || return 0\n` +
    `  mkdir -p "$ROOT/.runtime"\n` +
    // Written next to it and renamed over it, so an interrupted run cannot leave a half-written
    // record that parses as a fingerprint nobody produced.
    `  printf '{\\n  "fingerprint": "%s",\\n  "updatedUtc": "%s"\\n}\\n' "$FINGERPRINT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$RECORD.tmp"\n` +
    `  mv -f "$RECORD.tmp" "$RECORD"\n` +
    `}\n` +
    `STALE=0\n` +
    `if [ -d "$CORE/node_modules" ] && [ -n "$FINGERPRINT" ] && [ -n "$RECORDED" ] && [ "$RECORDED" != "$FINGERPRINT" ]; then STALE=1; fi\n` +
    `if [ -d "$CORE/node_modules" ] && [ "$STALE" = "0" ]; then\n` +
    `  echo "[2/3] Dependencies are up to date."\n` +
    `  [ -n "$RECORDED" ] || rv_record\n` +
    `else\n` +
    `  if [ "$STALE" = "1" ]; then echo "[2/3] The dependencies changed with the last update - bringing them up to date."\n` +
    `  else echo "[2/3] Installing dependencies. The first run takes several minutes."; fi\n` +
    `  RESTORED=0\n` +
    `  if [ -f "$ROOT/dependencies.lock.json" ] && node "$ROOT/tools/get-dependencies.mjs" "$ROOT"; then RESTORED=1; fi\n` +
    `  [ "$RESTORED" = "1" ] || (cd "$CORE" && npm ci)\n` +
    `  rv_record\n` +
    `fi\n` +
    `echo "[3/3] Checking realvirtual CONNECT. The first run downloads about 225 MB."\n` +
    `node "$ROOT/tools/get-connect.mjs" "$ROOT" --latest\n` +
    `echo\necho "The workspace is prepared. Start it with ./start.sh"\n`;
}

// The Linux shim, matching start.ps1: prepare, then hand the day-to-day start to CONNECT.
function generateStartShell() {
  return `#!/usr/bin/env sh\n` +
    `# Starts this workspace. Preparation lives in setup.sh; realvirtual CONNECT serves the viewer\n` +
    `# itself and starts the development server when the workspace is a source checkout, so there is\n` +
    `# ONE address whichever way it runs.\n` +
    `set -eu\nROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n` +
    `CONNECT_PORT=\${REALVIRTUAL_CONNECT_PORT:-5100}\nWEB_PORT=\${RV_WEB_DEV_PORT:-5173}\n` +
    `"$ROOT/setup.sh"\n` +
    `CONNECT="$ROOT/tools/connect/realvirtual-Connect"\n` +
    `if [ ! -x "$CONNECT" ]; then\n` +
    `  echo "realvirtual CONNECT is not in the workspace yet - run ./setup.sh" >&2\n` +
    `  exit 1\nfi\n` +
    `export REALVIRTUAL_CONNECT_PORT="$CONNECT_PORT"\nexport RV_WEB_DEV_PORT="$WEB_PORT"\n` +
    // The rollback route (plan-363 Phase 6): a CONNECT older than the launcher has no `web` block
    // in /health and never starts a development server, so the viewer would stay blank. Detected by
    // capability rather than by a version string, which beta and custom builds make unreliable.
    `"$CONNECT" --project-root "$ROOT" &\nCONNECT_PID=$!\n` +
    `HEALTH=""\n` +
    `if command -v curl >/dev/null 2>&1; then\n` +
    `  i=0\n` +
    `  while [ $i -lt 600 ]; do\n` +
    `    if ! kill -0 "$CONNECT_PID" 2>/dev/null; then echo "realvirtual CONNECT stopped on its own." >&2; exit 1; fi\n` +
    `    HEALTH=$(curl -fsS "http://127.0.0.1:$CONNECT_PORT/health" 2>/dev/null || true)\n` +
    `    [ -n "$HEALTH" ] && break\n` +
    `    i=$((i + 1)); sleep 1\n` +
    `  done\n` +
    `fi\n` +
    `case "$HEALTH" in\n` +
    `  *'"web"'*)\n` +
    `    echo "realvirtual WEB is running on http://localhost:$CONNECT_PORT" ;;\n` +
    `  '')\n` +
    `    echo "realvirtual CONNECT is starting on http://localhost:$CONNECT_PORT" ;;\n` +
    `  *)\n` +
    `    echo "This realvirtual CONNECT predates the built-in launcher - starting the development server separately."\n` +
    `    (cd "$ROOT/realvirtual-web" && npm run dev -- --port "$WEB_PORT" --strictPort) ;;\n` +
    `esac\n` +
    `wait "$CONNECT_PID"\n`;
}

function generateWorkspaceGuide(projectKey, deliveredDocs) {
  const docIndex = deliveredDocs
    .filter((name) => name.startsWith('doc-'))
    .map((name) => `- [${name}](realvirtual-web/${name})`)
    .join('\n');
  // Projectless: `projects/` exists and is empty, so the guide names the folder
  // rather than a project inside it (plan-434 Phase 4).
  const projectPath = projectKey ? `projects/${projectKey}` : 'projects/<your-project>';
  return `# Customer workspace development guide\n\n` +
    `## Structure and ownership\n\n` +
    (projectKey
      ? `- \`projects/${projectKey}/\` is the customer-owned development area. Edit project models, documentation, and plugins only there.\n`
      : `- \`projects/\` is the customer-owned development area and starts out empty. Create \`projects/<your-project>/\` and edit models, documentation, and plugins only there.\n`) +
    `- \`realvirtual-web/\`, \`realvirtual-web-pro/\`, \`connect/\`, and delivery manifests are delivery-managed and are replaced by the next delivery.\n\n` +
    `Put project plugin modules under \`${projectPath}/plugins/\`, export registerModelPlugins and unregisterModelPlugins, and bind each document through its PLUGIN slot (\`documents[].scriptRef\`). Compile the JavaScript sibling with \`npm run build:project-scripts -- ../${projectPath}\` from \`realvirtual-web/\`. A collecting index.ts is optional.\n\n` +
    `## Commands\n\n` +
    `Start the workspace from its root. realvirtual CONNECT serves the Viewer at http://localhost:5100 and starts the development server itself, so there is one address in every setup:\n\n` +
    `\`\`\`bash\npowershell -NoProfile -ExecutionPolicy Bypass -File .\\start.ps1\n\`\`\`\n\n` +
    `Run these checks from the workspace root:\n\n` +
    `\`\`\`bash\ncd realvirtual-web\nnpx tsc --noEmit\n\`\`\`\n\n` +
    `\`\`\`bash\ncd realvirtual-web\nnpm run build\n\`\`\`\n\n` +
    `## Recipes and documentation\n\n` +
    `The [workspace recipes](recipes/README.md) are the canonical, vendor-neutral instructions for recurring tasks. Follow them directly; assistant-specific commands are only adapters.\n\n` +
    `To turn a CAD assembly that is already open in the asset editor into a usable model - kinematic axes with drives that are proven to move, plus industrial materials - follow [Kinematize and materialize a CAD import](recipes/kinematize-cad-import.md). With Claude Code, run \`/kinematize\` or ask for the \`kinematize\` subagent, which follows that same recipe in its own context window. It never renames CAD nodes and never saves the asset; it also keeps a knowledge folder per asset in the work folder, so drop datasheets or notes there and they are read on the next run.\n\n` +
    `Each recurring task also has a short adapter for your assistant, written twice from the same text: \`.claude/commands/<name>.md\` (Claude Code: \`/<name>\`) and \`.agents/skills/<name>/SKILL.md\` (Codex and other tools that read Agent Skills: ask for the task or name the skill). Adapters: ${AGENT_ADAPTER_NAMES.map((name) => `\`${name}\``).join(', ')}. The domain adapters (robot, plc, commissioning-test, operator-panel, des, library) load the matching \`web_help\` guide from the running Viewer, so they always match the delivered version. Start with [Set up realvirtual CONNECT and the AI connection](recipes/connect-setup.md), take new releases with [Update the workspace](recipes/update.md), and use \`deploy-server\` to set up a company server with CONNECT.\n\n` +
    `${docIndex || '- No feature documents were delivered.'}\n\n` +
    `The MCP tool reference is [webviewer.mcp.md](realvirtual-web/webviewer.mcp.md). Use the documented \`web_*\` tools to inspect the running Viewer and prefer read-only diagnosis until a requested change is understood.\n\n` +
    `## Verification\n\nBefore submitting a change, run both \`npx tsc --noEmit\` and \`npm run build\` from \`realvirtual-web/\`.\n\n` +
    `## Data protection and licensing\n\n` +
    `Source code, GLB models, and PDF documents can be processed by the selected AI provider when supplied to an assistant. Share only data that the provider is permitted to process.\n\n` +
    `Never add AGPL licence headers automatically to files under \`${projectPath}/\`. Customer project code is commercial code and its ownership and usage are governed by the customer contract.\n`;
}

function writeWorkspaceFiles(root, coreRoot, privateRoot, project, projectKey, delivery, manifest, connectPin, deliveredDocs, hasDiagnosis = true, audience,
  connectRoot = join(privateRoot, '..', 'realvirtual-Connect~'), catalog = undefined, selfHosted = false) {
  const core = join(root, 'realvirtual-web');
  mkdirSync(join(core, 'public'), { recursive: true });
  writeFileSync(join(core, 'public', 'settings.json'), JSON.stringify(generatedSettings(project, delivery, connectPin, { selfHosted }), null, 2) + '\n');
  const features = deliverableFeatures(manifest, null, delivery, audience);
  const projectPlugins = listProjectPluginNames(root, projectKey);
  writeFileSync(join(root, 'README.md'), generateReadme(delivery, projectKey, bareDefaultModel(project), features, projectPlugins, hasDiagnosis, manifest, catalog) + '\nCustomer-owned extensions/ is never delivered or overwritten. Installation-wide extensions in extensions/ (beside projects/) load in this workspace and its typecheck; without the folder nothing is loaded.\n');
  writeWorkspaceRecipes(root, projectKey, bareDefaultModel(project), coreRoot);
  writeFileSync(join(root, 'CONTRIBUTING.md'), generateContributing(projectKey));
  const workspaceGuide = generateWorkspaceGuide(projectKey, deliveredDocs);
  writeFileSync(join(root, 'CLAUDE.md'), workspaceGuide);
  writeFileSync(join(root, 'AGENTS.md'), workspaceGuide);
  writeCustomerAgentFiles(root);
  // NO `LICENSE-commercial.md` (plan-739 F4). It used to be copied out of the private
  // sibling, and it was a PLACEHOLDER that said so in its own first line — "pending legal
  // review". A licence file that disqualifies itself is worse than none: the customer's
  // commercial terms are the signed delivery contract, and a stray file in the repository
  // can only ever contradict it. The draft stays in the private repository as internal
  // material; `generateContributing()` names the contract instead. `applySnapshot` replaces
  // everything outside `projects/`, so the file also disappears from the repositories that
  // already received it at their next delivery.
  writeFileSync(join(root, '.nvmrc'), `${REQUIRED_NODE_MAJOR}\n`);
  writeFileSync(join(root, '.gitattributes'), GENERATED_GIT_ATTRIBUTES.join('\n') + '\n');
  writeFileSync(join(root, '.gitignore'), '.runtime/\ntools/connect/\n**/node_modules/\n**/dist/\n!/realvirtual-web-dist/**\n.env*\n.npmrc*\nsecrets.local.json*\n*.secrets.json*\n.rv-*.tmp\n.rv-*.bak\n');
  // Two pairs, and the naming is the message (plan-363 Phase 6): setup prepares, start starts.
  // The shims stay because shortcuts, older documentation and habit point at them.
  writeFileSync(join(root, 'setup.ps1'), generateSetupPowerShell(hasDiagnosis));
  writeFileSync(join(root, 'start.ps1'), generateStartPowerShell());
  writeFileSync(join(root, 'setup.sh'), generateSetupShell());
  writeFileSync(join(root, 'start.sh'), generateStartShell());
  // `customerScoped` is what makes the projectless matrix a CUSTOMER matrix: without it a
  // null project key would fall back to the internal report and list every registration in
  // the manifest — including features this customer was never given (plan-434 Phase 4).
  writeFileSync(join(root, 'FEATURES.md'),
    renderFeatureMatrix(manifest, [delivery], projectKey, projectPlugins, { customerScoped: true, audience, catalog }));
  // Internal ops helpers live in the private repo (never on the public AGPL
  // remote) but are still delivered into the customer workspace under tools/.
  const getConnectSource = join(privateRoot, 'scripts', 'get-connect.mjs');
  const fallbackGetConnect = join(dirname(manifest.path), 'scripts', 'get-connect.mjs');
  const source = existsSync(getConnectSource) ? getConnectSource : fallbackGetConnect;
  if (existsSync(source)) {
    mkdirSync(join(root, 'tools'), { recursive: true });
    copyFileSync(source, join(root, 'tools', 'get-connect.mjs'));
  }
  const getDependenciesSource = join(privateRoot, 'scripts', 'get-dependencies.mjs');
  if (existsSync(getDependenciesSource)) {
    mkdirSync(join(root, 'tools'), { recursive: true });
    copyFileSync(getDependenciesSource, join(root, 'tools', 'get-dependencies.mjs'));
  }
  // The shared launcher functions travel WITH the workspace, not only with the installer: a
  // customer updates the workspace by `git pull` far more often than by reinstalling, and the
  // workspaceId rules have to stay in step with the CONNECT that reads them.
  const launcherSource = join(privateRoot, 'installer', 'payload', 'rv-launcher.ps1');
  if (existsSync(launcherSource)) {
    mkdirSync(join(root, 'tools'), { recursive: true });
    copyFileSync(launcherSource, join(root, 'tools', 'rv-launcher.ps1'));
  }
  // The native STEP converter (rv-step-convert + OCCT DLLs) is ExcludeFromSingleFile in
  // Connect.csproj, so the downloaded single-file exe never contains it. It travels as a
  // tracked workspace folder instead; rv-launcher.ps1 points StepImport__ConverterPath at it
  // before starting CONNECT. Windows-only by design (PlatformSupported gates the rest).
  const stepConverterSource = join(connectRoot, 'src', 'Connect', 'tools', 'rv-step-convert');
  if (existsSync(join(stepConverterSource, 'rv-step-convert.exe'))) {
    cpSync(stepConverterSource, join(root, 'tools', 'rv-step-convert'), { recursive: true, force: true });
  } else {
    console.warn(`[customer-workspace] WARNING: rv-step-convert not found at ${stepConverterSource}; CONNECT STEP import will be unavailable in this workspace.`);
  }
  const provisionInfluxSource = join(privateRoot, 'scripts', 'provision-influx.mjs');
  if (!existsSync(provisionInfluxSource)) {
    throw new Error(`InfluxDB provisioning helper not found: ${provisionInfluxSource}`);
  }
  mkdirSync(join(root, 'tools'), { recursive: true });
  copyFileSync(provisionInfluxSource, join(root, 'tools', 'provision-influx.mjs'));
  stageAppliance(privateRoot, root);
}

// Runtime state the appliance creates ON the box, which must never travel with a delivery:
// `.env` holds every generated secret, `state/` the resume markers of an installation in
// progress. Both are written by install.sh, and `.env*` would additionally trip the
// secret-bearing-file guard. `env.sample` (no leading dot) is the delivered template.
const APPLIANCE_RUNTIME_DIRS = new Set(['state']);

//! Stages the optional on-premise appliance installer into the customer workspace.
//
// The appliance is additive (plan-372 E11): `setup.ps1`/`start.ps1` never reference it, so a
// customer who does not want it just has one folder more. It is copied byte for byte — every
// runtime value (secrets, host address, measured IPs, certificates) is produced by `install.sh`
// on the box and never at staging time, which is what keeps the delivery deterministic.
//
// It ships from the commercial tier upward; this function is only reached from that path,
// because `writeWorkspaceFiles` itself is never called for a core-tier delivery.
function stageAppliance(privateRoot, root) {
  const source = join(privateRoot, 'appliance');
  // The generated README and recipes/setup-appliance.md both point at `appliance/`. A commercial
  // delivery that silently omitted it would ship a runbook for a folder that is not there - which
  // is exactly the defect this staging path was added to fix, so it fails loudly instead.
  if (!existsSync(source)) throw new Error(`Appliance installer not found: ${source}`);
  copyTree(source, join(root, 'appliance'), (rel, entry) => {
    if (isNonDeliveredBuildDir(entry)) return false;
    const name = entry.name.toLowerCase();
    if (entry.isDirectory() && APPLIANCE_RUNTIME_DIRS.has(name)) return false;
    return !name.startsWith('.env');
  });
}

//! Rewrites a public `@rv-private` stub so its relative core imports resolve from
//! its staged location `realvirtual-web-pro/src/<stubRel>` in the flat workspace layout.
function stubFallbackContent(stubSource, stubRel) {
  const stubDir = posix.dirname(stubRel);
  const depth = stubDir === '.' ? 0 : stubDir.split('/').length;
  return stubSource.replace(/(from\s*|import\s*\(?\s*)(['"])(\.\.?\/[^'"]+)\2/g, (match, prefix, quote, spec) => {
    const resolved = posix.normalize(posix.join(PRIVATE_STUB_ROOT, stubDir, spec));
    if (resolved.startsWith(`${PRIVATE_STUB_ROOT}/`)) return match; // sibling stub keeps its relative layout
    if (!resolved.startsWith('src/')) throw new Error(`Stub ${stubRel} imports outside the core src tree: ${spec}`);
    return `${prefix}${quote}${'../'.repeat(depth + 2)}realvirtual-web/${resolved}${quote}`;
  });
}

//! Stages public no-op stubs for `@rv-private` modules the delivery does not include.
//! With realvirtual-web-pro present, Vite aliases `@rv-private` hard to the pro tree
//! (no per-file fallback to src/private-stubs), so tier-excluded modules that core
//! imports (e.g. plugins/asset-editor/shared/*) must exist there as their public stubs.
//! (DES needs none since plan-680 — it is core code.)
function stagePrivateStubFallbacks(coreRoot, privateOutput) {
  walk(join(coreRoot, PRIVATE_STUB_ROOT), (absolute, rel, entry) => {
    if (!entry.isFile() || rel === 'private-plugins.ts') return;
    const target = join(privateOutput, 'src', rel);
    if (existsSync(target)) return;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, stubFallbackContent(readFileSync(absolute, 'utf8'), rel));
  });
}

//! Extends the staged vite.config so bare npm imports from the flat workspace
//! `projects/` tree resolve against the core node_modules (the dev-layout marker
//! checks in rv-private-resolver never match the customer projects/ path).
function patchCustomerViteResolver(coreOutput) {
  const path = join(coreOutput, 'vite.config.ts');
  if (!existsSync(path)) return;
  const source = readFileSync(path, 'utf8').replaceAll('resolveAudience({ env:', "resolveAudience({ fixed: 'customer', env:");
  const anchor = "&& !normalizedImporter.includes('realvirtual-web-pro')) return null;";
  if (!source.includes(anchor)) {
    throw new Error('vite.config.ts rv-private-resolver anchor not found; update patchCustomerViteResolver.');
  }
  writeFileSync(path, source.replace(anchor,
    "&& !normalizedImporter.includes('realvirtual-web-pro')\n"
    + "          && !normalizedImporter.startsWith(resolve(__dirname, '../projects').replace(/\\\\/g, '/') + '/')) return null;"));
}

function rewriteCustomerWorkspaceNames(root) {
  const textExtensions = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json', '.md', '.html']);
  const codeExtensions = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
  walk(root, (absolute, rel, entry) => {
    if (!entry.isFile()) return;
    const extension = rel.includes('.') ? rel.slice(rel.lastIndexOf('.')).toLowerCase() : '';
    if (!textExtensions.has(extension)) return;
    const source = readFileSync(absolute, 'utf8');
    let rewritten = source
      .replaceAll('realvirtual-WebViewer-Private~', 'realvirtual-web-pro')
      .replaceAll('realvirtual-WebViewer~', 'realvirtual-web');
    // Project files move one level up in the flat layout (dev: <private>/projects/<key>,
    // workspace: projects/<key>), so sibling-tree imports lose exactly one `../`.
    if (rel.startsWith('projects/') && codeExtensions.has(extension)) {
      rewritten = rewritten.replace(
        /(['"])((?:\.\.\/){2,})(realvirtual-web(?:-pro)?\/)/g,
        (_match, quote, ups, target) => `${quote}${ups.slice(3)}${target}`,
      );
    }
    if (rewritten !== source) writeFileSync(absolute, rewritten);
  });
}

//! Rewrites links in the copied core Markdown so a target the delivery does not carry degrades to
//! plain text instead of reaching {@link assertNoBrokenDocLinks} as a hard failure.
export function curateCoreMarkdownLinks(workspaceRoot, coreOutput) {
  const managedRootTargets = new Map([
    ['CLAUDE.md', '../CLAUDE.md'],
    ['CONTRIBUTING.md', '../CONTRIBUTING.md'],
    ['.claude/commands/', '../.claude/commands/'],
  ]);
  walk(coreOutput, (absolute, _rel, entry) => {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) return;
    const isCoreReadme = resolve(absolute) === resolve(join(coreOutput, 'README.md'));
    const source = readFileSync(absolute, 'utf8');
    const rewritten = mapMarkdownFencedProse(source, prose => prose.replace(
      /(!?)\[([^\]]*)\]\((<[^>\n]+>|[^)\n]+)\)/g,
      (full, marker, label, rawTarget) => {
        const target = normalizeMarkdownTarget(rawTarget);
        if (!target || marker === '!') return full;
        if (isCoreReadme && managedRootTargets.has(target)) {
          const replacement = managedRootTargets.get(target);
          return existsSync(resolve(dirname(absolute), replacement)) ? `[${label}](${replacement})` : label;
        }
        if (DELIVERY_DOC_LINK_REDIRECTS.has(target)) {
          const replacement = DELIVERY_DOC_LINK_REDIRECTS.get(target);
          if (existsSync(resolve(dirname(absolute), replacement))) return `[${label}](${replacement})`;
        }
        const destination = resolve(dirname(absolute), target);
        if (existsSync(destination)) return full;
        const fileName = basename(target);
        const normalizedTarget = target.replace(/\\/g, '/');
        if (NEVER_DELIVERED_DOCS.has(fileName) || CONDITIONAL_DELIVERED_DOCS.has(fileName)
            || normalizedTarget.startsWith('../realvirtual/') || normalizedTarget.includes('/Packages/')
            || SIBLING_CHECKOUT_LINK.test(normalizedTarget)
            || NON_DELIVERED_DOC_LINK_PREFIXES.some((prefix) => normalizedTarget.startsWith(prefix))
            || !isWithin(workspaceRoot, destination)) return label;
        return full;
      }));
    if (rewritten !== source) writeFileSync(absolute, rewritten);
  });
}

//! Fails when a delivered Markdown file contains a relative link or image path that is absent.
export function assertNoBrokenDocLinks(stagingRoot) {
  const root = resolve(stagingRoot);
  walk(root, (absolute, rel, entry) => {
    if (isNonDeliveredBuildDir(entry, rel)) return false;
    // realvirtual-web/recipes/ is the bundler's copy, imported with `?raw` by the MCP help tool.
    // Its links are authored for the workspace-level recipes/ — the copy the customer actually
    // reads, and the one this walk still checks. Checking the build-input copy would demand two
    // incompatible sets of relative paths in one file.
    if (entry.isDirectory() && toPosix(rel) === 'realvirtual-web/recipes') return false;
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) return;
    for (const { target } of markdownLinks(readFileSync(absolute, 'utf8'))) {
      const destination = resolve(dirname(absolute), target);
      if (!isWithin(root, destination) || !existsSync(destination)) {
        throw new Error(`Broken Markdown link in ${rel}: ${target}`);
      }
    }
  });
}

//! True when `RV_KEEP_STAGING=1` asks every staging owner to leave its temp workspace behind,
//! so a failed deploy or delivery stays forensically inspectable (plan-487).
export function keepStagingRequested(env = process.env) {
  return String(env.RV_KEEP_STAGING ?? '').trim() === '1';
}

//! Runs `action` and removes `stagingRoot` if it throws — the cleanup belongs to whoever
//! CREATED the temp directory, because a caller whose call failed never received a handle to
//! remove it. Before this, every deploy that failed while copying or building left an
//! `rv-customer-workspace-*` directory in the system temp folder (855 of them by 2026-09-15).
//! `RV_KEEP_STAGING=1` keeps the directory and says where it is.
export function withStagingCleanup(stagingRoot, action) {
  try {
    return action();
  } catch (error) {
    if (keepStagingRequested()) {
      console.warn(`[staging] kept after failure (RV_KEEP_STAGING=1): ${stagingRoot}`);
    } else {
      // A node_modules junction into the shared build cache is unlinked, not followed.
      try { rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* the original error wins */ }
    }
    throw error;
  }
}

//! Creates an allowlisted source tree in the flat customer workspace layout.
//! With no `destinationRoot` the tree goes into a fresh temp directory that is removed again
//! when staging itself fails (see withStagingCleanup); a caller-owned `destinationRoot` is
//! left to its owner.
export function stageFilteredSourceTree(options) {
  if (options.destinationRoot) return stageFilteredSourceTreeAt(options, resolve(options.destinationRoot));
  const created = mkdtempSync(join(tmpdir(), 'rv-customer-workspace-'));
  return withStagingCleanup(created, () => stageFilteredSourceTreeAt(options, created));
}

/** Only the workspace COPY is transformed, before the generator indexes/commits it.
 * Raw is the delivery default. In particular, raw rows/manifests are not re-stamped.
 */
export async function compressWorkspaceProjects(staged, options = {}) {
  const reports = [];
  const roots = [join(staged.workspaceRoot, 'projects')];
  const library = join(staged.coreRoot, 'public', LIBRARY_ROOT);
  if (existsSync(join(library, 'project.json'))) roots.push(library);
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const rows = await compressStagedGlbs(root, {
      ...options, channel: 'delivery', customer: { delivery: { compress: staged.delivery?.compress } },
    });
    // Delivery has no signature. Change only rows whose bytes changed; retain authored
    // mtimes rather than introducing staging wall-clock times (repeat deliveries must match).
    const manifests = new Map();
    for (const row of rows.filter(row => row.decision === 'draco')) {
      const manifest = manifests.get(row.projectJsonPath) ?? readJson(row.projectJsonPath);
      const doc = manifest.documents.find(doc => doc.id === row.documentId);
      doc.sha256 = row.sha256;
      doc.sizeBytes = row.dracoBytes;
      manifests.set(row.projectJsonPath, manifest);
    }
    for (const [path, manifest] of manifests) {
      const newline = readFileSync(path, 'utf8').endsWith('\n') ? '\n' : '';
      writeFileSync(path, JSON.stringify(manifest, null, 2) + newline);
    }
    reports.push(...rows.map(row => ({ ...row, path: toPosix(relative(staged.workspaceRoot, join(root, row.path))) })));
  }
  reportPublishDraco(reports, options.log ?? console.log);
  return reports;
}

function stageFilteredSourceTreeAt(options, destinationRoot) {
  const coreRoot = resolve(options.coreRoot);
  const privateRoot = resolve(options.privateRoot);
  // plan-2588: the CONNECT checkout the native tools are copied from. Defaults to the private
  // tree's sibling, which is what it always was; a hotfix names the trio's own checkout.
  const connectRoot = options.connectRoot ? resolve(options.connectRoot) : join(privateRoot, '..', 'realvirtual-Connect~');
  // `projectKey` is the PRIMARY project: the one the generated README, settings,
  // recipes and CONNECT payload are written for. `projectKeys` is the full set a
  // customer repository carries (§2.10); a single-project delivery is simply the
  // case where the two agree. The primary always comes first.
  const projectKey = options.projectKey ?? options.projectKeys?.[0] ?? null;
  // No primary key means no projects at all (plan-434 Phase 4). Deriving the list
  // from `projectKeys` first would produce `[null]` for an empty array, and that
  // null would then be joined into a path.
  const projectKeys = !projectKey ? []
    : options.projectKeys
      ? [projectKey, ...options.projectKeys.filter((key) => key !== projectKey)]
      : [projectKey];
  // Check ALL project keys and library sources before even the core is copied.
  const onlinePublishFor = key => options.onlinePublish === true && key === projectKey;
  const sourceLibraries = {
    projectsDir: options.librarySources?.projectsDir ?? join(privateRoot, 'projects'),
    libraries: options.librarySources?.libraries ?? {},
  };
  for (const key of projectKeys) {
    const dir = join(privateRoot, 'projects', key);
    if (!existsSync(dir)) throw new Error(`Project not found: ${dir}`);
    assertProjectDistributable(dir, sourceLibraries, 'workspace', { onlinePublish: onlinePublishFor(key) });
  }
  for (const folder of [LIBRARY_ROOT, DEMO_PROJECT_FOLDER]) {
    const dir = join(coreRoot, 'public', folder);
    if (existsSync(join(dir, 'project.json'))) assertProjectDistributable(dir, {}, 'workspace');
  }
  const audience = options.audience;
  const profile = options.profile ?? { tier: 'core', restrictedFeatures: [] };
  const manifestPath = join(privateRoot, 'tier-manifest.json');
  const manifest = existsSync(manifestPath)
    ? loadTierManifest(manifestPath)
    : { defaults: 'internal', rules: [], registrations: {}, path: manifestPath };
  if (existsSync(destinationRoot) && readdirSync(destinationRoot).length > 0) {
    throw new Error(`Destination must be empty: ${destinationRoot}`);
  }
  mkdirSync(destinationRoot, { recursive: true });
  const coreOutput = join(destinationRoot, 'realvirtual-web');
  mkdirSync(coreOutput, { recursive: true });
  const deliveredDocs = selectedDocumentation(manifest, profile, audience);
  const excludes = deliverableSourceExcludes(manifest, profile, audience);
  // The public demo content (scenes/ + aasx/) belongs to the hosted demo site, not to the
  // product: a customer delivery never receives it. The tier alone cannot decide that any
  // more, because the demo site is now ALSO built from the commercial tier
  // (`bunny-deploy --demo`: commercial code, public demo content). `includePublicDemoContent`
  // is the caller's explicit statement of which of the two this staging is; the default is
  // the previous rule and keeps every existing caller unchanged.
  const includePublicDemoContent = options.includePublicDemoContent
    ?? (profile.tier === 'core' && !projectKey);
  copyCore(coreRoot, coreOutput, deliveredDocs, deliveredPublicModels(coreRoot), {
    includePublicDemoContent,
    // plan-646: only the --demo deploy, which regenerates them just before staging.
    includeGeneratedFiles: options.includeGeneratedFiles === true,
  });
  copyLibraryIntoCore(coreRoot, coreOutput, {
    demo: options.includePublicDemoContent === true && options.workspaceFiles === false,
  });
  const trustedLibraryCode = createTrustedLibraryCodeStaging(coreOutput, options.trustedLibraryCodeKeys);
  // The demo as a PROJECT, for the customer channels only (plan-737 F4/F5). The
  // public demo deploy is not staged this way: there `includePublicDemoContent`
  // kept `public/demo-realvirtual/` where it already is, and copying it a second
  // time into `projects/` would list the demo twice on the hosted channel.
  if (!includePublicDemoContent) copyDemoRealvirtualFolder(coreRoot, destinationRoot);

  let delivery = options.delivery ?? null;
  let project = options.project ?? null;
  let privateOutput = null;
  // The projectless (standard) delivery: the product, with an empty `projects/`
  // folder the customer fills themselves (plan-434 Phase 4). It has no primary
  // project, so it has no project.json, no models, no CONNECT payload and no
  // delivery config to look up BY project — the caller must hand one over,
  // because `loadDeliveryConfig` resolves through a project key that is not there.
  const projectless = projectKeys.length === 0;
  // A CDN deploy stages CODE, not a repository. It needs the filtered private tree and the
  // generated `private-plugins.ts`, but none of the customer workspace files — README,
  // setup/start scripts, recipes, FEATURES.md, the CONNECT helpers — and it has no delivery
  // config to write them from. `writeWorkspaceFiles` would additionally overwrite the core
  // `public/settings.json` with a generated customer settings file, which is exactly the
  // artifact the hosted deploy then injects GA/news into. `workspaceFiles: false` is that
  // case (`bunny-deploy --demo`); every other caller keeps the workspace files.
  const workspaceFiles = options.workspaceFiles !== false;
  if (profile.tier !== 'core') {
    if (projectless && !delivery && workspaceFiles) {
      throw new Error('Projectless staging needs an explicit delivery config (a standard customer). '
        + 'Load it with loadDeliveryConfigByCustomer() and pass it as options.delivery.');
    }
    if (!projectless) delivery ??= loadDeliveryConfig(privateRoot, projectKey, manifest);
    // The project folders are read from the Git index, and the two guards that make that
    // statement true run HERE — before the first byte is copied anywhere (plan-739 F8/F9).
    // A delivery that aborts has cost nothing; one that half-copied a folder and then
    // discovered the problem would have to be reasoned about.
    const trackedProjectFiles = new Map();
    for (const key of projectKeys) {
      const tracked = gitTrackedProjectFiles(privateRoot, key);
      if (tracked) {
        assertProjectTreeClean(privateRoot, key);
        assertNoUnfetchedLfsObjects(privateRoot, key, tracked);
      }
      trackedProjectFiles.set(key, tracked);
    }
    if (!projectless) project ??= readJson(join(privateRoot, 'projects', projectKey, 'project.json'));
    privateOutput = join(destinationRoot, 'realvirtual-web-pro');
    mkdirSync(join(privateOutput, 'src'), { recursive: true });
    stageWasmSourceTree(join(privateRoot, 'src'), join(privateOutput, 'src'), rel => {
      const sourceRel = `src/${rel}`;
      const resolvedTier = resolveTier(manifest, sourceRel);
      return sourceAllowed(resolvedTier, profile) && !excludes(sourceRel);
    });
    stagePrivateStubFallbacks(coreRoot, privateOutput);
    patchCustomerViteResolver(coreOutput);
    writeFileSync(join(privateOutput, 'src', 'private-plugins.ts'), generateCustomerPrivatePlugins(manifest, profile, audience));
    const deliveredManifest = {
      defaults: 'internal',
      rules: manifest.rules.filter((rule) => sourceAllowed(rule, profile) && (!rule.feature || deliverableFeatures(manifest, null, profile, audience).includes(rule.feature))).map(({ matcher: _matcher, ...rule }) => rule),
      // internalBody names an internal module of the private build only (plan-2674 D9): a delivery
      // never carries that module, so its manifest does not name it either.
      registrations: Object.fromEntries(deliverableFeatures(manifest, null, profile, audience)
        .map((feature) => {
          const { internalBody: _internalBody, ...registration } = manifest.registrations[feature];
          return [feature, registration];
        })),
    };
    writeFileSync(join(privateOutput, 'tier-manifest.json'), JSON.stringify(deliveredManifest, null, 2) + '\n');
    writePrunedPrivatePackage(privateRoot, privateOutput);
    // The Private licence policy travels with the private tree (plan-544 F12): the staged build
    // reads it from `<private>/third-party/` exactly like the dev checkout does, and a customer
    // workspace keeps it so the customer's own `npm run build` judges the same package set.
    const privatePolicy = join(privateRoot, 'third-party', 'license-policy.json');
    if (existsSync(privatePolicy)) {
      mkdirSync(join(privateOutput, 'third-party'), { recursive: true });
      copyFileSync(privatePolicy, join(privateOutput, 'third-party', 'license-policy.json'));
    }
    // Vendored runtime assets of delivered features (plan-550 F12): the private package has no
    // `public/`, so a feature's loose files live in `assets/<name>/` and a Vite plugin serves /
    // emits them (`cinematicAssetsPlugin` → `<base>oidn/`, `<base>envmaps/`). Staged only with their feature.
    for (const [feature, folder] of PRIVATE_FEATURE_ASSET_DIRS) {
      const source = join(privateRoot, 'assets', folder);
      if (!existsSync(source) || !deliverableFeatures(manifest, null, profile, audience).includes(feature)) continue;
      copyTree(source, join(privateOutput, 'assets', folder), (rel, entry) => entry.isDirectory() || !excludes(`assets/${folder}/${rel}`));
    }
    // `rag/` holds the embedded form of this project's document corpus - a build INPUT of
    // bundle-rag.mjs, versioned next to the documents it was computed from (LFS, hundreds of
    // MB). The customer receives its filtered OUTPUT as connect/rag.zip and has no use for the
    // seed; staging it would push the whole index into the customer repo and trip the
    // oversized-file guard, which is exactly how this was noticed.
    const projectExcluded = new Set(['.git', 'rag']);
    // Nothing is delivered into `projects/` here, but the folder itself is: it is
    // the one place in the workspace that belongs to the customer, and an empty
    // directory does not survive Git. `.gitkeep` is the only vendor file that ever
    // lands under `projects/`, and the merge treats everything there as the
    // customer's (§6.7) — which is precisely why it can be seeded once and then
    // left alone forever.
    if (projectless) {
      const projectsOutput = join(destinationRoot, 'projects');
      mkdirSync(projectsOutput, { recursive: true });
      writeFileSync(join(projectsOutput, '.gitkeep'), '');
      // plan-735 Phase 1b/1d: the generated, vendor-owned deploy-root manifest.
      // HERE and not in `copyDemoAssetsIntoCore()`: `projectless` is only known
      // at this point (it is computed well after that call), and this is also
      // the first point AFTER `copyCore()`'s `public/project.json` filter — the
      // filter that would otherwise delete the file we just wrote (R4).
      //
      // …but NOT for the public demo staging. `bunny-deploy --demo` is also
      // projectless and also commercial-tier, so it reaches this branch — while
      // `includePublicDemoContent` is precisely the caller's statement that this
      // is the DEMO and not a customer delivery. For it `copyCore()` deliberately
      // KEPT the authorized `public/project.json` (`prj_sample`, kind `demo`,
      // the curated documents incl. DemoPlanner), and generating over it would
      // hand the hosted demo a `prj_delivery_standard` manifest with nothing but
      // the reference model in it. The generated manifest is for customers who
      // have no manifest of their own; the demo has one.
      if (!includePublicDemoContent) writeGeneratedDeliveryManifest(coreOutput, delivery);
    }
    for (const key of projectKeys) {
      const projectOutput = join(destinationRoot, 'projects', key);
      const tracked = trackedProjectFiles.get(key);
      // Directories get their own answer, because `copyTree` asks about them and
      // `git ls-files` never mentions them — see trackedDirectories().
      const trackedDirs = tracked ? trackedDirectories(tracked) : null;
      // The project's `.rvprojectignore` holds here exactly as on a hosted deploy:
      // one matcher, `projectIgnoreReason()`, for every channel (internal notes stay home).
      const ignoreRules = readProjectIgnoreRules(join(privateRoot, 'projects', key));
      const ignored = [];
      copyTree(join(privateRoot, 'projects', key), projectOutput, (rel, entry) => {
        if (rel.split('/').some((segment) => projectExcluded.has(segment))) return false;
        if (projectIgnoreReason(rel, { isDir: entry.isDirectory(), ignoreRules })) {
          ignored.push(entry.isDirectory() ? `${rel}/` : rel);
          return false;
        }
        if (!tracked) return true;
        return entry.isDirectory() ? trackedDirs.has(rel) : tracked.has(rel);
      });
      if (tracked) {
        const staged = [...tracked].filter((rel) =>
          !rel.split('/').some((segment) => projectExcluded.has(segment))
          && !projectIgnoreReason(rel, { ignoreRules }));
        console.log(`[staging] projects/${key}: ${staged.length} Git-tracked file(s) staged.`);
      }
      if (ignored.length) {
        console.log(`[staging] projects/${key}: .rvprojectignore keeps back ${ignored.length} path(s): ${ignored.join(', ')}`);
      }
      const customerProjectConfig = readJson(join(projectOutput, 'project.json'));
      delete customerProjectConfig.delivery;
      // plan-735 Phase 1a (F1), RESOLVED THE OTHER WAY — deliberately.
      //
      // The plan located the reference-model `documents[]` row here, at this
      // seam. It cannot live here: `copyDemoAssetsIntoCore()` delivers
      // `DemoRealvirtualWeb.glb` into the workspace's DEPLOY root
      // (`realvirtual-web/public/models/`), not into `projects/<key>/`, so a row
      // in THIS manifest names a file that is not under this manifest's root —
      // a guaranteed 404, and the plan-731 release gate
      // (`assertManifestResolves`, applied to `projects/<key>/`) rejects it on
      // exactly that rule. Writing it anyway would trade a silent fill for a
      // silent dead row.
      //
      // The row therefore belongs to the deploy root, which is where the
      // generated vendor manifest declares it for the projectless channel
      // (`writeGeneratedDeliveryManifest`). The project-bearing channel needs no
      // equivalent: all three `development` customers in the register declare
      // their own `models` section already (verified 2026-09-01 over
      // `projects/*/project.json`), so Vektor B (§2.2) does not reach them, and
      // their boot resolves through `settings.defaultModel` against `entries`,
      // which `/__api/private-models` (dev) and `models.json` (deploy) still
      // fill after the glob is gone. Generating a deploy-root manifest for them
      // would be the actual regression: `hasDeployedManifest()` would flip true,
      // the bundled backend would outrank their workspace, and the delivery
      // would boot the reference model instead of the customer's machine.
      writeFileSync(join(projectOutput, 'project.json'), JSON.stringify(customerProjectConfig, null, 2) + '\n');
      // plan-778 F15: the library projects it uses travel with it, trimmed, under
      // `projects/<key>/libraries/<projectId>/` (hints rewritten in this copy only).
      // Sources: `options.librarySources` (`--projects-dir` / `--library`), else the
      // private tree's own `projects/`. An unresolvable library stops the delivery here,
      // before anything reaches a customer repository.
      trimProjectLibraries(projectOutput, {
        ...sourceLibraries,
        realvirtualLibraryDir: existsSync(join(coreOutput, 'public', LIBRARY_PROJECT))
          ? join(coreOutput, 'public', LIBRARY_ROOT)
          : null,
        label: `projects/${key}`,
        verifySourceFolder: libraryGitGuard(privateRoot),
      }, { onlinePublish: onlinePublishFor(key), log: (line) => console.log(line), trustedCodeKeys: trustedLibraryCode.keys });
    }
    // hasDiagnosis:false (a --no-rag delivery) ships no connect/ payload, so the generated README
    // and start.ps1 must not promise or hash a diagnosis package that is not there. It defaults to
    // true so every existing caller keeps describing a normal delivery; only the generator's
    // explicit --no-rag run turns it off.
    if (workspaceFiles) {
      writeWorkspaceFiles(destinationRoot, coreRoot, privateRoot, project, projectKey, delivery, manifest, options.connectPin ?? null, deliveredDocs, options.hasDiagnosis ?? true, audience, connectRoot,
        options.featureCatalogPath ? loadFeatureCatalog(options.featureCatalogPath) : undefined, options.selfHosted);
    }
  }
  // Every customer workspace is wired for `@rv-ext` (option A, plan-2329, widened to all workspaces
  // by Thomas 2026-12-03); the generated vite config falls back to the stub when no local
  // `extensions/` folder exists. The hosted channel stays register-governed and fail-closed.
  const hostedExt = options.hostedExtensions === true;
  const extensionsEnabled = extensionsWiringEnabled(delivery, { hosted: hostedExt, publicDemo: includePublicDemoContent });
  if (hostedExt && delivery?.extensions?.enabled === true && !includePublicDemoContent)
    stageExtensions(privateRoot, join(destinationRoot, 'extensions'), delivery);
  writeWorkspaceTsconfig(coreOutput, extensionsEnabled);

  if (options.connectArtifacts) {
    const connectOutput = join(destinationRoot, 'connect');
    mkdirSync(connectOutput, { recursive: true });
    for (const name of ['rag.zip', 'project-config.json']) {
      const source = join(options.connectArtifacts, name);
      if (!existsSync(source)) throw new Error(`CONNECT delivery artifact missing: ${source}`);
      copyFileSync(source, join(connectOutput, name));
    }
  }
  if (options.connectPin) writeFileSync(join(destinationRoot, 'connect.lock.json'), JSON.stringify(options.connectPin, null, 2) + '\n');
  // Pin even reused scripts before the general name rewrite could make Pro look canonical.
  const adapter = join(coreOutput, 'scripts/lib/rv-publish-audience.mjs');
  if (existsSync(adapter)) {
    const source = readFileSync(adapter, 'utf8').replace(/^const CHECKOUT = .*;$/m, 'const CHECKOUT = null;');
    if (!source.includes('const CHECKOUT = null;')) throw new Error('Cannot pin the delivered publisher to customer.');
    writeFileSync(adapter, source);
  }
  rewriteCustomerWorkspaceNames(destinationRoot);
  trustedLibraryCode.write();
  // Customer workspaces only (no CDN deploy, no core-only staging); after the name rewrite, so the
  // SBOMs describe the manifests as delivered. A failure throws and stops the delivery.
  if (workspaceFiles && privateOutput) writeWorkspaceSboms(destinationRoot, coreOutput, privateOutput, { runner: options.sbomRunner, forbiddenPrefixes: [PRUNED_PRIVATE_SCOPE] });
  curateCoreMarkdownLinks(destinationRoot, coreOutput);
  assertNoBrokenDocLinks(destinationRoot);
  return { workspaceRoot: destinationRoot, coreRoot: coreOutput, privateRoot: privateOutput, project, projectKey, projectKeys, delivery, manifest };
}

//! A generated stub fallback is byte-identical to the transformed public stub shipped in the core tree,
//! so nothing private fits in there: no leak for either check (a withheld development body has one too).
function isStubFallback(workspaceRoot, absolute, srcRel) {
  const stub = join(workspaceRoot, 'realvirtual-web', PRIVATE_STUB_ROOT, srcRel);
  return existsSync(stub) && readFileSync(absolute, 'utf8') === stubFallbackContent(readFileSync(stub, 'utf8'), srcRel);
}

//! Rejects private source files that do not belong to the selected profile.
export function assertNoCrossTierLeak(workspaceRoot, manifest, profile, audience) {
  const excludes = deliverableSourceExcludes(manifest, profile, audience);
  const privateTree = join(workspaceRoot, 'realvirtual-web-pro');
  if (existsSync(privateTree)) walk(privateTree, (absolute, rel, entry) => {
    if (entry.isFile() && excludes(wasmOwnerPath(rel)) && !(rel.startsWith('src/') && isStubFallback(workspaceRoot, absolute, rel.slice(4)))) throw new Error(`Development source leak: ${rel}.`);
  });
  const privateSource = join(privateTree, 'src');
  if (!existsSync(privateSource)) return;
  walk(privateSource, (absolute, rel, entry) => {
    if (!entry.isFile() || rel === 'private-plugins.ts') return;
    const resolved = resolveTier(manifest, wasmOwnerPath(`src/${rel}`));
    if (sourceAllowed(resolved, profile) || isStubFallback(workspaceRoot, absolute, rel)) return;
    throw new Error(`Cross-tier source leak: ${rel} (${resolved.tier}).`);
  });
}

//! Project keys that are also the name of a vendor the product supports (the Festo
//! FHPP drive profile is `rv-drive-festo-fhpp.ts`). Inside the viewer SOURCE trees and
//! inside the customer's OWN project folders (a project plugin that reads Festo AAS data)
//! such a name is the vendor, not a foreign project; everywhere else it is still refused.
export const PRODUCT_NAME_PROJECT_KEYS = new Set(['festo']);
const SOURCE_TREE_PREFIXES = ['realvirtual-web/src/', 'realvirtual-web-pro/src/'];

//! Rejects links, nested Git metadata, secrets, foreign projects and oversized files.
export function assertWorkspaceGuards(workspaceRoot, options = {}) {
  const root = resolve(workspaceRoot);
  // The foreign-name guard now works against the SET of projects this repository
  // legitimately carries (§2.10). With a single key it was impossible to deliver a
  // second project to the same customer: its own folder name would have read as a
  // foreign customer's name and aborted the delivery.
  const own = new Set((options.projectKeys ?? (options.projectKey ? [options.projectKey] : []))
    .map((value) => value.toLowerCase()));
  const foreign = (options.knownProjectKeys ?? []).map((value) => value.toLowerCase()).filter((value) => !own.has(value));
  // Collect mode (plan-679 Phase 4): with `options.collect` (an array) every violation is pushed
  // as `{ guard, kind, message }` instead of thrown, so a release check reports all of them in one
  // run. Two kinds, with fixed semantics:
  //  - structure guards (link, nested .git, secret-bearing name) report and do NOT enter the
  //    subtree / read the file — a forbidden directory is never read further;
  //  - content guards (size, foreign name, secret content, doc links, LFS) report and go on.
  const collect = Array.isArray(options.collect) ? options.collect : null;
  const report = (guard, kind, message) => {
    if (!collect) throw new Error(message);
    collect.push({ guard, kind, message });
  };
  walk(root, (absolute, rel, entry) => {
    if (isNonDeliveredBuildDir(entry, rel)) return false;
    try {
      assertNotLink(absolute);
    } catch (error) {
      report('link', 'structure', error.message);
      return false;
    }
    const segments = rel.split('/');
    if (segments[0].toLowerCase() === '.git') return false;
    if (segments.some((segment) => segment.toLowerCase() === '.git')) {
      report('nested-git', 'structure', `Nested .git is forbidden: ${rel}`);
      return false;
    }
    if (entry.isDirectory()) {
      // A directory named like a secret (`.env.d/`) is a structure finding in collect mode; the
      // throwing mode keeps reporting it on the first file inside, exactly as before.
      if (collect && isSecretPath(rel)) {
        report('secret-name', 'structure', `Secret-bearing file is forbidden: ${rel}`);
        return false;
      }
      return;
    }
    const lower = rel.toLowerCase();
    if (isSecretPath(rel)) {
      report('secret-name', 'structure', `Secret-bearing file is forbidden: ${rel}`);
      return;
    }
    const size = statSync(absolute).size;
    if (size > MAX_DELIVERY_FILE_BYTES
      && (!options.lfsRepoRoot || !hasLfsFilter(options.lfsRepoRoot, rel))) {
      report('size', 'content', `Oversized delivery file: ${rel}`);
    }
    // The build comes only from the staged source that already passed the foreign-name
    // guard. Minified vendor protocol names are not customer material. Exempt exactly
    // realvirtual-web-dist/, never similarly named folders or copies nested elsewhere.
    const inWebDist = rel.startsWith('realvirtual-web-dist/');
    const inSource = SOURCE_TREE_PREFIXES.some((prefix) => lower.startsWith(prefix))
      || (segments[0].toLowerCase() === 'projects' && own.has((segments[1] ?? '').toLowerCase()));
    if (!inWebDist && foreign.some((name) => lower.includes(name) && !(inSource && PRODUCT_NAME_PROJECT_KEYS.has(name)))) {
      report('foreign-name', 'content', `Foreign customer name found in ${rel}.`);
    }
    const ext = lower.slice(lower.lastIndexOf('.'));
    if (!SECRET_SCAN_EXTENSIONS.has(ext)) return;
    // requireParser (plan-679 Phase 1): on the delivery path a missing TypeScript parser is a
    // hard error. Falling back silently would bring the comment false positive straight back.
    // Not a finding in collect mode either: without the parser no result of the scan is valid.
    const violation = secretContentViolation(lower, ext, readFileSync(absolute, 'utf8'),
      { requireParser: !inWebDist, patternsOnly: inWebDist, loadTypeScript: options.loadTypeScript });
    if (violation) report('secret-content', 'content', violation);
  });
  try {
    assertNoBrokenDocLinks(root);
  } catch (error) {
    report('doc-links', 'content', error.message);
  }
  if (options.lfsRepoRoot) {
    try {
      assertLfsPointer(options.lfsRepoRoot);
    } catch (error) {
      report('lfs', 'content', error.message);
    }
  }
}

//! Scans build outputs for forbidden sentinel content, independent of chunk filenames.
export function assertNoSentinelInArtifacts(distRoot, sentinels) {
  walk(distRoot, (absolute, rel, entry) => {
    if (!entry.isFile() || !/\.(?:js|css|wasm|map)$/i.test(rel)) return;
    const bytes = readFileSync(absolute);
    for (const sentinel of sentinels) {
      if (bytes.includes(Buffer.from(sentinel))) throw new Error(`Foreign sentinel found in build artifact ${rel}.`);
    }
  });
}

// The release tag names the delivered viewer version. The prefix moved from `viewer-v` to
// `realvirtual-v` with 6.3.16 (2026-08-07) when the product was renamed; both are accepted, because
// a repository delivered before that carries the old prefix on its baseline and re-reading it must
// not fail. Kept in sync with deliver.mjs, which gates the same tag before it builds anything.
export const RELEASE_TAG_PATTERN = /^(?:realvirtual|viewer)-v\d+\.\d+\.\d+(?:[-+].+)?$/;
export const RELEASE_TAG_HINT = 'realvirtual-vX.Y.Z';

//! Returns deterministic Git provenance and enforces clean/tagged source gates.
export function gitProvenance(repoRoot, { requireTag = false } = {}) {
  const cwd = resolve(repoRoot);
  const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8' }).trim();
  if (status) throw new Error(`Git tree is dirty: ${cwd}`);
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
  const tags = execFileSync('git', ['tag', '--points-at', 'HEAD'], { cwd, encoding: 'utf8' }).trim().split(/\r?\n/).filter(Boolean);
  if (requireTag && !tags.some((tag) => RELEASE_TAG_PATTERN.test(tag))) {
    throw new Error(`Core HEAD must carry a ${RELEASE_TAG_HINT} release tag: ${cwd}`);
  }
  return { commit, tags };
}

// plan-2588: the source roots of a delivery (tool canonical, sources named) live in their own module.
export { SOURCE_ROOT_FLAGS, resolveSourceRoots, sourceRootArgv, sourceRootArgvSlots } from './lib/rv-source-roots.mjs';

//! Reads the Plastic changeset from the workspace header; unavailable Plastic is non-fatal.
export function readPlasticChangeset(workspaceRoot) {
  try {
    const header = execFileSync('cm', ['status', '--header'], {
      cwd: resolve(workspaceRoot), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    const match = header.match(/\bcs:(\d+)\b/i);
    if (match) return Number.parseInt(match[1], 10);
    console.warn('[customer-workspace] Plastic changeset missing from cm status --header; version suffix omitted.');
  } catch (error) {
    console.warn(`[customer-workspace] Plastic changeset unavailable; version suffix omitted: ${error?.message ?? error}`);
  }
  return null;
}

//! Hashes a directory tree by relative path and content.
export function hashTree(root, excludes = []) {
  const hash = createHash('sha256');
  const files = [];
  walk(root, (absolute, rel, entry) => { if (entry.isFile() && !excludes.some((pattern) => globRegex(pattern).test(rel))) files.push([absolute, rel]); });
  for (const [absolute, rel] of files.sort((a, b) => a[1].localeCompare(b[1]))) {
    hash.update(rel); hash.update('\0'); hash.update(readFileSync(absolute)); hash.update('\0');
  }
  return hash.digest('hex');
}

function quoteNpmArg(argument) {
  return /[\s"^&|<>()%!]/.test(argument) ? `"${argument.replace(/"/g, '""')}"` : argument;
}

function runNpm(args, options) {
  if (process.platform !== 'win32') return execFileSync('npm', args, options);
  // Node >= 18.20/20.12 (CVE-2024-27980) refuses to spawn .cmd/.bat without a shell,
  // so build a controlled command string with cmd.exe-quoted arguments.
  return execFileSync(['npm.cmd', ...args.map(quoteNpmArg)].join(' '), { ...options, shell: true });
}

// ─── Shared build cache (plan-487) ────────────────────────────────────────
//
// `<RV_BUILD_CACHE|tmp>/rv-build-cache/<profileKey>/node_modules` is shared by every local
// `--fast` build on the machine: two deploys (or a deploy and a delivery) with the same
// profile key read the same directory, a restored build even reads it through a junction for
// the whole Vite run. Deleting a profile is therefore only safe when nobody reads it, and
// that is what the reader/writer protection below decides:
//
// - READERS register a lease file (`rv-build-cache.locks/leases/<profileKey>/<pid>-<uuid>.lease`)
//   before they restore, and remove it only when their build has ended — including the
//   failure path.
// - WRITERS (restore-failure discard, pruning, publishing a freshly populated profile) take the
//   short-lived writer lock (`rv-build-cache.locks/writer`, an atomic `mkdirSync`) and delete
//   a profile only when no live lease names it. Deletion is a rename into a trash folder under
//   the lock and the slow `rmSync` after it, so the lock is never held for gigabytes of I/O.
//
// The locks live NEXT TO the cache directory rather than inside it, so the cache directory
// keeps listing nothing but profiles. A lease or writer lock whose process is gone is stale and
// ignored: a crashed build must not pin a profile forever.

const BUILD_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const BUILD_CACHE_LOCK_WAIT_MS = 10 * 60 * 1000;
const BUILD_CACHE_LOCK_CLAIM_GRACE_MS = 30 * 1000;
const BUILD_CACHE_PROFILE_NAME = /^[0-9a-f]{64}$/;
const BUILD_CACHE_LEFTOVER_NAME = /^\.rv-build-(?:trash|profile)-/;

//! The runtime a node_modules tree was installed for: Node major, module ABI, platform and CPU
//! architecture. Part of the profile key, because native modules built for one ABI do not load
//! under another — and a local Node update changes none of the lockfiles.
export function buildRuntimeIdentity() {
  return `node-${process.versions.node.split('.')[0]}|abi-${process.versions.modules}|${process.platform}-${process.arch}`;
}

function buildProfileKey(workspaceRoot, coreRoot, runtimeIdentity = buildRuntimeIdentity()) {
  const lockfiles = [['realvirtual-web/package-lock.json', join(coreRoot, 'package-lock.json')]];
  const proLock = join(workspaceRoot, 'realvirtual-web-pro', 'package-lock.json');
  if (existsSync(proLock)) lockfiles.push(['realvirtual-web-pro/package-lock.json', proLock]);
  try {
    const hash = createHash('sha256');
    hash.update('runtime'); hash.update('\0'); hash.update(String(runtimeIdentity)); hash.update('\0');
    for (const [label, path] of lockfiles) {
      if (!existsSync(path)) return null;
      hash.update(label); hash.update('\0'); hash.update(readFileSync(path)); hash.update('\0');
    }
    return hash.digest('hex');
  } catch (error) {
    console.warn(`[build-cache] Lockfile hash unavailable; running npm ci: ${error?.message ?? error}`);
    return null;
  }
}

//! Installs the private package's dependencies into a staged workspace — the step the core's
//! `postinstall` performs after `npm ci`, needed again after a build-cache hit that skips it.
//! No-op without a staged private package or without the script.
function runPrivateDependencyInstall(workspaceRoot, coreRoot, env) {
  const script = join(coreRoot, 'scripts', 'install-private-dependencies.mjs');
  if (!existsSync(join(workspaceRoot, 'realvirtual-web-pro', 'package.json')) || !existsSync(script)) return;
  execFileSync(process.execPath, [script], { cwd: coreRoot, env, stdio: 'inherit' });
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function buildCacheLockRoot(cacheBase) {
  return `${cacheBase}.locks`;
}

function buildCacheLeaseDir(cacheBase, profileKey) {
  return join(buildCacheLockRoot(cacheBase), 'leases', profileKey);
}

function writerLockAbandoned(lockDir) {
  try {
    const owner = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8'));
    return !processIsAlive(owner.pid);
  } catch {
    // No owner yet: either a claim between mkdir and write, or a crash in exactly that gap.
    try {
      return Date.now() - statSync(lockDir).mtimeMs > BUILD_CACHE_LOCK_CLAIM_GRACE_MS;
    } catch {
      return false;
    }
  }
}

//! Runs `action` under the machine-wide writer lock of one cache directory. Returns
//! `{ acquired, value }`; `acquired: false` after `waitMs` means "leave the cache alone".
function withBuildCacheWriteLock(cacheBase, action, { waitMs = BUILD_CACHE_LOCK_WAIT_MS } = {}) {
  const lockRoot = buildCacheLockRoot(cacheBase);
  const lockDir = join(lockRoot, 'writer');
  mkdirSync(lockRoot, { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      if (writerLockAbandoned(lockDir)) {
        // Rename before removing: of two processes breaking the same stale lock only one wins
        // the rename, and the other simply retries its mkdir.
        const grave = `${lockDir}.abandoned-${process.pid}-${randomUUID()}`;
        try { renameSync(lockDir, grave); rmSync(grave, { recursive: true, force: true }); } catch { /* lost the race */ }
        continue;
      }
      if (Date.now() >= deadline) return { acquired: false, value: undefined };
      sleepSync(50);
    }
  }
  try {
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now() }));
    return { acquired: true, value: action() };
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

// Caller holds the writer lock.
function registerBuildCacheLease(cacheBase, profileKey) {
  const dir = buildCacheLeaseDir(cacheBase, profileKey);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${process.pid}-${randomUUID()}.lease`);
  writeFileSync(path, JSON.stringify({ pid: process.pid, at: Date.now() }));
  return { cacheBase, profileKey, path };
}

//! Registers a reader lease on one build-cache profile; null when the writer lock stayed busy.
//! `runBuild` holds one from before the restore until its build has ended.
export function acquireBuildCacheLease(cacheBase, profileKey, { waitMs = BUILD_CACHE_LOCK_WAIT_MS } = {}) {
  const claimed = withBuildCacheWriteLock(cacheBase, () => registerBuildCacheLease(cacheBase, profileKey), { waitMs });
  return claimed.acquired ? claimed.value : null;
}

//! Releases a lease from acquireBuildCacheLease (null-safe).
export function releaseBuildCacheLease(lease) {
  if (!lease) return;
  try { rmSync(lease.path, { force: true }); } catch { /* a stale lease is ignored by its pid anyway */ }
}

// Caller holds the writer lock. Leases of dead processes are removed on the way.
function liveBuildCacheLeases(cacheBase, profileKey, ownLease = null) {
  const dir = buildCacheLeaseDir(cacheBase, profileKey);
  if (!existsSync(dir)) return 0;
  let live = 0;
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (ownLease && resolve(path) === resolve(ownLease.path)) continue;
    if (processIsAlive(Number.parseInt(name, 10))) live++;
    else rmSync(path, { force: true });
  }
  return live;
}

// Caller holds the writer lock. Moves one cache entry aside; the caller removes it after unlocking.
function detachBuildCacheEntry(cacheBase, name) {
  const trash = join(cacheBase, `.rv-build-trash-${randomUUID()}`);
  try {
    renameSync(join(cacheBase, name), trash);
    return trash;
  } catch (error) {
    console.warn(`[build-cache] Could not move ${name} aside; leaving it in place: ${error?.message ?? error}`);
    return null;
  }
}

function removeBuildCacheTrash(paths) {
  for (const path of paths) {
    if (!path) continue;
    try { rmSync(path, { recursive: true, force: true }); } catch (error) {
      console.warn(`[build-cache] Could not remove ${path}: ${error?.message ?? error}`);
    }
  }
}

// Caller holds the writer lock. Profiles unused for `maxAgeMs` that no live lease names, plus
// abandoned population/trash folders of the same age. `keepKey` is the caller's own profile.
function detachAgedBuildCacheProfiles(cacheBase, { keepKey, maxAgeMs = BUILD_CACHE_MAX_AGE_MS, now = Date.now() }) {
  const trash = [];
  if (!existsSync(cacheBase)) return trash;
  for (const entry of readdirSync(cacheBase, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === keepKey) continue;
    const isProfile = BUILD_CACHE_PROFILE_NAME.test(entry.name);
    if (!isProfile && !BUILD_CACHE_LEFTOVER_NAME.test(entry.name)) continue;
    let ageMs;
    try { ageMs = now - statSync(join(cacheBase, entry.name)).mtimeMs; } catch { continue; }
    if (ageMs < maxAgeMs) continue;
    if (isProfile && liveBuildCacheLeases(cacheBase, entry.name) > 0) continue;
    const detached = isProfile ? detachBuildCacheEntry(cacheBase, entry.name) : join(cacheBase, entry.name);
    if (!detached) continue;
    trash.push(detached);
    if (isProfile) rmSync(buildCacheLeaseDir(cacheBase, entry.name), { recursive: true, force: true });
  }
  return trash;
}

function touchBuildCacheProfile(profileRoot) {
  const now = new Date();
  try { utimesSync(profileRoot, now, now); } catch { /* age is a pruning hint, not a correctness input */ }
}

//! A profile whose restore failed is deleted — but only when no other build reads it right now.
function discardBrokenBuildCacheProfile(cacheBase, profileKey, ownLease) {
  const outcome = withBuildCacheWriteLock(cacheBase, () => {
    const others = liveBuildCacheLeases(cacheBase, profileKey, ownLease);
    return others > 0 ? { others, trash: null } : { others, trash: detachBuildCacheEntry(cacheBase, profileKey) };
  });
  if (!outcome.acquired) {
    console.warn('[build-cache] Cache lock busy; the unrestorable profile is left in place.');
    return;
  }
  if (outcome.value.others > 0) {
    console.warn(`[build-cache] Cache restore failed, but ${outcome.value.others} other build(s) read this profile; leaving it in place.`);
    return;
  }
  removeBuildCacheTrash([outcome.value.trash]);
}

//! Where a profile keeps the private package's own `node_modules` (`realvirtual-web-pro/node_modules`,
//! the result of `install-private-dependencies.mjs`). Same profile, because the profile key
//! already hashes the staged private lockfile — the one `npm ci` of that step installs from.
const PRIVATE_CACHE_DIR = 'private';

//! Restores the private package's dependencies from a profile by COPY, never by junction: the
//! staged layout (`<ws>/realvirtual-web-pro/node_modules`) must stay exactly what `npm ci` makes,
//! because module resolution walks up from the real path and a junction into the cache would
//! change which `node_modules` the private packages' own imports find. Returns true on success.
function restoreCachedPrivateDependencies(profileRoot, workspaceRoot) {
  const cached = join(profileRoot, PRIVATE_CACHE_DIR, 'node_modules');
  const proRoot = join(workspaceRoot, 'realvirtual-web-pro');
  if (!existsSync(cached) || !existsSync(join(proRoot, 'package.json'))) return false;
  const target = join(proRoot, 'node_modules');
  try {
    rmSync(target, { recursive: true, force: true });
    cpSync(cached, target, { recursive: true, force: true });
    return true;
  } catch (error) {
    rmSync(target, { recursive: true, force: true });
    console.warn(`[build-cache] Private dependency restore failed; installing them: ${error?.message ?? error}`);
    return false;
  }
}

//! Adds the private package's freshly installed `node_modules` to an existing profile. Like
//! populateBuildCache: copy into a private temp folder outside the lock, swap in under it. A
//! failure never fails the build. Returns true when the profile now holds them.
function populatePrivateDependencyCache(cacheBase, profileKey, workspaceRoot) {
  const profileRoot = join(cacheBase, profileKey);
  const source = join(workspaceRoot, 'realvirtual-web-pro', 'node_modules');
  const finalDir = join(profileRoot, PRIVATE_CACHE_DIR);
  if (!existsSync(source) || !existsSync(join(profileRoot, 'node_modules'))) return false;
  if (existsSync(join(finalDir, 'node_modules'))) return true;
  const temporary = mkdtempSync(join(cacheBase, '.rv-build-profile-'));
  try {
    cpSync(source, join(temporary, 'node_modules'), { recursive: true, force: true });
  } catch (error) {
    removeBuildCacheTrash([temporary]);
    console.warn(`[build-cache] Private dependency cache population failed; this build remains valid: ${error?.message ?? error}`);
    return false;
  }
  const outcome = withBuildCacheWriteLock(cacheBase, () => {
    if (existsSync(join(finalDir, 'node_modules'))) return { installed: true, trash: [temporary] };
    if (!existsSync(join(profileRoot, 'node_modules'))) return { installed: false, trash: [temporary] };
    const trash = existsSync(finalDir) ? [detachBuildCacheEntry(profileRoot, PRIVATE_CACHE_DIR)] : [];
    try {
      renameSync(temporary, finalDir);
      return { installed: true, trash };
    } catch {
      return { installed: false, trash: [...trash, temporary] };
    }
  });
  if (!outcome.acquired) {
    removeBuildCacheTrash([temporary]);
    return false;
  }
  removeBuildCacheTrash(outcome.value.trash);
  return outcome.value.installed;
}

function restoreCachedNodeModules(cacheNodeModules, targetNodeModules) {
  rmSync(targetNodeModules, { recursive: true, force: true });
  try {
    symlinkSync(cacheNodeModules, targetNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
    return 'link';
  } catch (linkError) {
    rmSync(targetNodeModules, { recursive: true, force: true });
    try {
      cpSync(cacheNodeModules, targetNodeModules, { recursive: true, force: true });
      return 'copy';
    } catch (copyError) {
      rmSync(targetNodeModules, { recursive: true, force: true });
      console.warn(`[build-cache] Cache restore failed; running npm ci: ${copyError?.message ?? copyError} (link: ${linkError?.message ?? linkError})`);
      return null;
    }
  }
}

function populateBuildCache(cacheBase, profileKey, sourceNodeModules, ownLease) {
  const profileRoot = join(cacheBase, profileKey);
  if (!existsSync(sourceNodeModules)) {
    console.warn('[build-cache] npm ci did not create node_modules; cache was not populated.');
    return false;
  }
  mkdirSync(cacheBase, { recursive: true });
  if (existsSync(join(profileRoot, 'node_modules'))) return true;
  // The copy is the slow part and runs outside the writer lock, into a private folder; only
  // the swap into place is locked.
  const temporaryProfile = mkdtempSync(join(cacheBase, '.rv-build-profile-'));
  try {
    cpSync(sourceNodeModules, join(temporaryProfile, 'node_modules'), { recursive: true, force: true });
  } catch (error) {
    removeBuildCacheTrash([temporaryProfile]);
    console.warn(`[build-cache] Cache population failed; this build remains valid: ${error?.message ?? error}`);
    return false;
  }
  const outcome = withBuildCacheWriteLock(cacheBase, () => {
    // Another build published the same profile while this one was copying.
    if (existsSync(join(profileRoot, 'node_modules'))) return { installed: true, trash: [temporaryProfile] };
    const trash = [];
    if (existsSync(profileRoot)) {
      // A partial profile (no node_modules). Replacing it is a delete, so the lease rule applies.
      if (liveBuildCacheLeases(cacheBase, profileKey, ownLease) > 0) {
        return { installed: false, trash: [temporaryProfile], reason: 'the partial profile is in use' };
      }
      const detached = detachBuildCacheEntry(cacheBase, profileKey);
      if (!detached) return { installed: false, trash: [temporaryProfile], reason: 'the partial profile could not be moved' };
      trash.push(detached);
    }
    try {
      renameSync(temporaryProfile, profileRoot);
    } catch (error) {
      return { installed: false, trash: [...trash, temporaryProfile], reason: error?.message ?? String(error) };
    }
    return { installed: true, trash };
  });
  if (!outcome.acquired) {
    removeBuildCacheTrash([temporaryProfile]);
    console.warn('[build-cache] Cache lock busy; cache was not populated. This build remains valid.');
    return false;
  }
  removeBuildCacheTrash(outcome.value.trash);
  if (!outcome.value.installed) {
    console.warn(`[build-cache] Cache population skipped; this build remains valid: ${outcome.value.reason}`);
    return false;
  }
  touchBuildCacheProfile(profileRoot);
  return true;
}

//! Local wall-clock time as "YYYY-MM-DD HH:MM". Deliberately not toISOString(), which is UTC
//! and would read an hour or two off the clock the operator is looking at.
function localBuildTimestamp(now = new Date()) {
  const pad = value => String(value).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    + ` ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

//! The build-metadata environment a staged build cannot work out for itself.
//!
//! vite.config.ts asks git for build number, commit and commit date — but a deploy compiles a
//! FILTERED STAGING TREE that carries no `.git`, so every one of those calls fell back and the
//! delivered bundle claimed "web build 0" with no commit and today's date. Reading them here,
//! in the source repository, and handing them over as environment is what makes a delivered
//! build say the truth. `RV_BUILD_TIME` is the one value git cannot answer: when this build ran.
//!
//! Without git (no binary, no repository) only `RV_BUILD_TIME` is returned — the three git
//! values are simply left out and vite.config.ts behaves exactly as it does today.
export function buildMetadataEnv(sourceRoot = SOURCE_ROOT, now = new Date()) {
  const env = { RV_BUILD_TIME: localBuildTimestamp(now) };
  // stderr is swallowed on purpose: "not a git repository" is an expected answer here, not a
  // fault, and printing it into a deploy log reads like one.
  const read = args => {
    try {
      const value = execFileSync('git', args, { cwd: sourceRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return value.trim() || null;
    } catch {
      return null;
    }
  };
  const webBuild = read(['rev-list', '--count', 'HEAD']);
  if (webBuild) env.RV_WEB_BUILD = webBuild;
  const commit = read(['rev-parse', '--short', 'HEAD']);
  if (commit) env.RV_COMMIT = commit;
  const buildDate = read(['log', '-1', '--format=%cd', '--date=short']);
  if (buildDate) env.RV_BUILD_DATE = buildDate;
  return env;
}

//! plan-680 §2.3 3b — null when `distDir` carries the DES feature chunk, else the reason.
//! DES is core code since plan-680, so every built delivery (any tier, any profile) must
//! ship it; `feature-chunks.json` is written by every production build (rvFeatureChunksPlugin).
export function desFeatureChunkProblem(distDir) {
  const table = join(distDir, 'feature-chunks.json');
  if (!existsSync(table)) return `DES chunk check: ${table} is missing — not a production build of this core?`;
  let rows;
  try { rows = JSON.parse(readFileSync(table, 'utf8')); } catch (error) { return `DES chunk check: ${table} is unreadable (${error.message})`; }
  const des = rows?.des;
  if (!des || !Array.isArray(des.files) || des.files.length === 0) {
    return 'incompatible core: plan-680 needs DES in the core — the built dist has no des feature chunk '
      + `(${table}). Update both repos together (realvirtual-WebViewer~ and realvirtual-WebViewer-Private~).`;
  }
  const missing = des.files.filter((file) => !existsSync(join(distDir, file)));
  if (missing.length > 0) return `DES chunk check: feature-chunks.json names files the dist does not have: ${missing.join(', ')}`;
  return null;
}

//! Constructs the build environment without inheriting internal code or source-map switches.
export function buildEnvironment(workspaceRoot, coreRoot, options = {}, inherited = process.env) {
  const candidate = resolve(workspaceRoot);
  const env = { ...inherited };
  env.RV_AUDIENCE = options.audience ?? 'customer';
  delete env.RV_EXTENSIONS_DIR;
  delete env.RV_SOURCEMAP;
  if ((options.mode ?? 'private') === 'private') delete env.RV_INTERNAL;
  env.RV_EXTENSIONS_DIR = join(coreRoot, 'src', 'ext-stubs');
  if (options.mode !== 'demo' && options.mode !== 'public' && options.extensionsEnabled === true)
    env.RV_EXTENSIONS_DIR = join(candidate, 'extensions');
  if (options.mode === 'public') { env.VITE_PUBLIC_BUILD = '1'; delete env.VITE_PRIVATE_BUILD; }
  else if (options.mode === 'demo') {
    // The hosted demo: the COMMERCIAL code as a compiled application, on the public demo
    // content. So neither switch is set — `VITE_PUBLIC_BUILD` would alias `@rv-private` to
    // the stubs and leave the site without a single commercial feature, and
    // `VITE_PRIVATE_BUILD` is what suppresses the bundled example scenes (see
    // `discoverPublishedScenes` in src/main.ts), which are the demo.
    delete env.VITE_PUBLIC_BUILD;
    delete env.VITE_PRIVATE_BUILD;
    // Hard, not inherited: whatever the operator's shell or .env says, a publicly hosted
    // build ships neither the internal tier (agents, omniverse, internal-plugins) nor source
    // maps — a `.map` next to these chunks IS the private TypeScript source.
    delete env.RV_INTERNAL;
    delete env.RV_SOURCEMAP;
    // RV_COMMERCIAL makes the demo installable. The AGPL watermark no longer depends on it
    // (plan-679 Phase 9): every build with the private tree drops it at build time — see
    // scripts/lib/rv-agpl-attribution.mjs. ADR-047 holds unchanged:
    // The demo IS the commercial product (ADR-047); an AGPL watermark on a build that
    // contains code absent from the public repo would be a false licensing statement.
    env.RV_COMMERCIAL = '1';
  }
  else { delete env.VITE_PUBLIC_BUILD; env.VITE_PRIVATE_BUILD = '1'; }
  // plan-679 Phase 3: the notices tier of a customer workspace is its DELIVERY tier, so the
  // licence check judges the private policy against what this tier actually carries. Never
  // inherited: a public, demo or full private build must not pick it up from the shell.
  delete env.RV_NOTICES_TIER;
  if (options.noticesTier !== undefined && options.mode !== 'public' && options.mode !== 'demo') {
    if (!DELIVERY_TIERS.includes(options.noticesTier)) {
      throw new Error(`runBuild: noticesTier "${options.noticesTier}" is not a delivery tier (${DELIVERY_TIERS.join(', ')}).`);
    }
    env.RV_NOTICES_TIER = options.noticesTier;
  }
  if (options.base) env.VITE_BASE = options.base;
  // plan-646 F14: the public-demo welcome window (`__RV_DEMO_WELCOME__`). Set explicitly to
  // '1' or '0' for EVERY build — whatever the operator's shell or .env says is overwritten, so
  // only bunny-deploy's `--demo --path demo` decision (demoWelcomeForTarget) can switch it on.
  // The shared build cache holds node_modules only (keyed by lockfiles + runtime); `npm run
  // build` always runs afresh below with this env, so a cache hit cannot carry the other value.
  env.RV_DEMO_WELCOME = options.mode === 'demo' && options.demoWelcome === true ? '1' : '0';
  // The "realvirtual public demo for evaluation" notice (#rv-demo-notice, scripts/lib/
  // rv-agpl-attribution.mjs): ONLY the public demo (demo mode AND demoWelcome, i.e. target path `demo`) switches it on; set explicitly for every
  // build, so a customer workspace / private deploy can never inherit it from the shell.
  env.RV_DEMO_NOTICE = options.mode === 'demo' && options.demoWelcome === true ? '1' : '0';
  // Marks this as OUR staged release build for the third-party notices (plan-544 F11): without
  // RV_NOTICES_MODE the plugin uses the release default (warn until Phase 6, then enforce),
  // while a customer's own `npm run build` — which never passes through here — stays warn.
  env.RV_NOTICES_RELEASE_BUILD = '1';
  // The lighter /dev build profile: only on an explicit request, never from the shell.
  delete env.RV_DEV_FAST_BUILD;
  if (options.devFast === true) env.RV_DEV_FAST_BUILD = '1';
  return env;
}

//! Runs npm ci and the production build from the filtered workspace core.
//!
//! `fast: true` reuses a cached node_modules for an unchanged lockfile/runtime profile and
//! holds a reader lease on that profile until the build has ended (see "Shared build cache").
//! Test seams: `npmRunner`, `cacheRestore` (replaces the junction/copy restore),
//! `runtimeIdentity` (replaces buildRuntimeIdentity()) and `sourceRoot` (the repository the
//! build metadata is read from).
//!
//! `fast: true` also keeps the private package's own dependencies in the profile (a COPY, see
//! restoreCachedPrivateDependencies): a hit whose profile already holds them skips the private
//! `npm ci` (~1 min on the dev PC), a hit without them installs and then adds them.
//! `devFast: true` (the /dev watcher only, `bunny-deploy --dev-fast`) sets `RV_DEV_FAST_BUILD=1`
//! for the Vite build - the lighter build profile vite.config.ts reads. Never inherited: every
//! other build has the variable removed. `onTiming(step, ms)` receives the duration of each step
//! (`deps`, `private-deps`, `vite-build`, `provenance`); it must not throw.
export function runBuild(workspaceRoot, options = {}) {
  const candidate = resolve(workspaceRoot);
  const coreRoot = existsSync(join(candidate, 'realvirtual-web', 'package.json')) ? join(candidate, 'realvirtual-web') : candidate;
  if (options.dryRun) return { coreRoot, distDir: join(coreRoot, 'dist'), dryRun: true, cacheStatus: 'disabled' };
  const env = buildEnvironment(candidate, coreRoot, options);
  // The version line the built bundle shows. Additive: an operator who already set one of
  // these in the environment keeps their value, and a checkout without git contributes only
  // the build time.
  for (const [key, value] of Object.entries(buildMetadataEnv(options.sourceRoot ?? SOURCE_ROOT))) {
    if (!env[key] || !String(env[key]).trim()) env[key] = value;
  }
  const npmRunner = options.npmRunner ?? runNpm;
  const restoreCache = options.cacheRestore ?? restoreCachedNodeModules;
  const targetNodeModules = join(coreRoot, 'node_modules');
  let cacheStatus = options.fast ? 'rebuild' : 'disabled';
  let cacheMethod = null;
  let profileKey = null;
  let installDependencies = true;
  let populateCache = false;
  let cacheBase = null;
  let lease = null;
  let privateCached = false;
  const timed = (step, action) => {
    const started = Date.now();
    try { return action(); } finally {
      try { options.onTiming?.(step, Date.now() - started); } catch { /* timing is diagnostics only */ }
    }
  };
  try {
    const depsStarted = Date.now();
    if (options.fast) {
      profileKey = buildProfileKey(candidate, coreRoot, options.runtimeIdentity ?? buildRuntimeIdentity());
      if (profileKey) {
        cacheBase = join(process.env.RV_BUILD_CACHE || tmpdir(), 'rv-build-cache');
        mkdirSync(cacheBase, { recursive: true });
        // One writer-locked step: register this build as a reader of its profile, and prune
        // aged profiles nobody reads. The lease stays until the build below has ended.
        const claimed = withBuildCacheWriteLock(cacheBase, () => ({
          lease: registerBuildCacheLease(cacheBase, profileKey),
          trash: detachAgedBuildCacheProfiles(cacheBase, { keepKey: profileKey }),
        }));
        if (!claimed.acquired) {
          console.warn('[build-cache] Cache lock busy; running npm ci without the cache.');
          cacheBase = null;
        } else {
          lease = claimed.value.lease;
          removeBuildCacheTrash(claimed.value.trash);
          const profileRoot = join(cacheBase, profileKey);
          const cachedNodeModules = join(profileRoot, 'node_modules');
          if (existsSync(cachedNodeModules)) {
            cacheMethod = restoreCache(cachedNodeModules, targetNodeModules);
            if (cacheMethod) {
              cacheStatus = 'hit';
              installDependencies = false;
              touchBuildCacheProfile(profileRoot);
              // The cache holds realvirtual-web/node_modules only. The private package's own
              // dependencies (realvirtual-web-pro/node_modules, e.g. three-gpu-pathtracer for the
              // cinematic renderer) come from the core's postinstall — which a cache hit skips with
              // `npm ci`. Run that step explicitly, so a hit builds exactly what a miss builds
              // (/dev failed on every hit from 2026-10-04 to 2026-10-09). Idempotent: it installs
              // only what is missing and does nothing without a private package.
              // The profile may hold them already (keyed by the same private lockfile): then the
              // copy replaces the install. The install script cannot be asked instead - it
              // compares the installed version against the manifest RANGE (`^0.20.0`) and so
              // reinstalls on every run.
              privateCached = timed('private-deps', () => {
                if (restoreCachedPrivateDependencies(profileRoot, candidate)) return true;
                (options.privateDepsRunner ?? runPrivateDependencyInstall)(candidate, coreRoot, env);
                return false;
              });
            } else {
              discardBrokenBuildCacheProfile(cacheBase, profileKey, lease);
            }
          }
        }
      }
    }
    if (installDependencies) {
      if (existsSync(targetNodeModules) && lstatSync(targetNodeModules).isSymbolicLink()) {
        rmSync(targetNodeModules, { recursive: true, force: true });
      }
      npmRunner(['ci'], { cwd: coreRoot, env, stdio: 'inherit' });
      populateCache = Boolean(options.fast && profileKey && cacheBase);
    }
    try { options.onTiming?.('deps', Date.now() - depsStarted); } catch { /* diagnostics only */ }
    // The bundle is a PRODUCTION build whatever the caller's shell exports: an inherited
    // NODE_ENV=development turns `import.meta.env.DEV` on in the bundle. Only this step is forced -
    // `npm ci` above keeps the inherited value, because NODE_ENV=production would skip devDependencies.
    // (vite.config.ts defines `__RV_DEV_SERVER__` false for every build as the second, independent guard.)
    timed('vite-build', () => npmRunner(['run', 'build'], { cwd: coreRoot, env: { ...env, NODE_ENV: 'production' }, stdio: 'inherit' }));
    // plan-680 §2.3 3b: DES is core code — a built delivery without its lazy body chunk
    // came from an incompatible tree pair and must not ship. Only after a real build (a
    // test that replaces the runner produces no dist).
    if (!options.npmRunner) {
      const problem = desFeatureChunkProblem(join(coreRoot, 'dist'));
      if (problem) throw new Error(problem);
    }
    if (populateCache) populateBuildCache(cacheBase, profileKey, targetNodeModules, lease);
    if (options.fast && profileKey && cacheBase && !privateCached) populatePrivateDependencyCache(cacheBase, profileKey, candidate);
    const distDir = join(coreRoot, 'dist');
    timed('provenance', () => writeFileSync(join(distDir, '.rv-build-provenance.json'), JSON.stringify({
      sourceTreeSha256: hashTree(candidate, ['realvirtual-web/dist/**', '**/node_modules/**']),
      mode: options.mode ?? 'private',
      project: options.projectKey ?? null,
      fast: Boolean(options.fast),
    }, null, 2) + '\n'));
    return { coreRoot, distDir, dryRun: false, cacheStatus, cacheMethod, profileKey };
  } finally {
    releaseBuildCacheLease(lease);
  }
}

// ─── Merged snapshot (plan-700 §2.2, §2.4-§2.6) ──────────────────────────

//! Runs git in a repository and returns stdout; `allowFailure` turns an expected
//! non-zero exit (no HEAD yet, unknown tag) into `null` instead of a throw.
function gitIn(cwd, args, { allowFailure = false } = {}) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  } catch (error) {
    if (allowFailure) return null;
    throw error;
  }
}

//! Reads a delivery manifest out of a clone, tolerating absence and damage. Both
//! mean the same thing to the caller: this repository does not say what it last
//! received, so nothing may be inferred from it.
export function readCloneDeliveryManifest(clone) {
  const path = join(clone, 'delivery-manifest.json');
  if (!existsSync(path)) return readDeliveryManifest(null);
  try {
    return readDeliveryManifest(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return readDeliveryManifest(null);
  }
}

// ─── delivery-manifest.json (plan-738 §2.3, §2.8) ────────────────────────
//
// What survived the vendor-merge abriss. The three-way merge is gone; the
// delivery BASELINE is not. The tag a delivery leaves behind is still what the
// tier gate reads its private-source inventory out of, and the manifest is still
// how a repository states which version it last received.

/** Current delivery-manifest schema version. v3 dropped `vendorGlobs`/`keptByCustomer`. */
export const DELIVERY_MANIFEST_VERSION = 3;

//! The oldest schema whose `baselineTag` still means something. v1 predates the
//! field entirely, which is the honest answer "there is no basis"; v2 carried it
//! with exactly the meaning v3 gives it, so a v2 manifest is read, not refused.
const OLDEST_MANIFEST_WITH_BASELINE = 2;

/** The Git tag a delivery leaves behind, and reads back as its next baseline. */
export function baselineTagFor(version) {
  return `delivery/${version}`;
}

/**
 * Reads the baseline out of a delivery manifest, tolerating v1 and v2.
 *
 * A v1 manifest (every repository delivered before plan-700) carries no
 * `baselineTag`, which is the honest answer "there is no basis". A v2 one does,
 * and it means there exactly what it means in v3, so it is read rather than
 * refused — the two fields v3 dropped are simply never looked at again.
 *
 * Forwards compatibility is deliberately NOT offered in the other direction: a
 * rollback to the pre-738 code has to revert the manifest with it (§5.10).
 */
export function readDeliveryManifest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { manifestVersion: 1, baselineTag: null, projects: {} };
  }
  const version = Number.isInteger(raw.manifestVersion) ? raw.manifestVersion : 1;
  if (version < OLDEST_MANIFEST_WITH_BASELINE) {
    return { ...raw, manifestVersion: version, baselineTag: null, projects: {} };
  }
  return {
    ...raw,
    manifestVersion: version,
    baselineTag: typeof raw.baselineTag === 'string' && raw.baselineTag ? raw.baselineTag : null,
    projects: raw.projects && typeof raw.projects === 'object' && !Array.isArray(raw.projects) ? raw.projects : {},
  };
}

/**
 * Adds the v3 baseline fields to an existing delivery manifest.
 *
 * Additive: `coreCommit`, `privateCommit`, `profile` and the rest keep their
 * names and meaning. What v3 no longer writes is the per-project `vendorGlobs`
 * block — there are no zones left for it to describe — and `keptByCustomer`,
 * which recorded the outcome of a merge that no longer happens.
 *
 * Still deliberately absent, as in v2: a per-file hash map. The customer
 * repository already maintains a complete, trustworthy hash tree — its own
 * history — and a second one in JSON would be churn that is *also* incomplete,
 * because it can only know the paths we sent.
 */
export function withDeliveryBaseline(base, { version, projects }) {
  return {
    manifestVersion: DELIVERY_MANIFEST_VERSION,
    ...base,
    baselineTag: baselineTagFor(version),
    projects: Object.fromEntries(Object.entries(projects ?? {}).map(([key, project]) => [key, {
      projectSchemaVersion: project?.schemaVersion ?? null,
    }])),
  };
}

/**
 * Parses the output of `git ls-files -s -z` into a `path -> blobOid` map.
 *
 * Kept separate from the process call so the parsing is testable and so the
 * caller can decide how to run Git — `git hash-object` in a directory without a
 * `.git` bypasses the LFS clean filter and would hash the real binary on one
 * side and the pointer on the other.
 */
export function parseLsFiles(output) {
  const map = {};
  for (const record of output.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [, oid] = record.slice(0, tab).split(/\s+/);
    const path = record.slice(tab + 1);
    if (oid && path) map[path] = oid;
  }
  return map;
}

/**
 * Parses the output of `git ls-tree -r -z <tree>` into a `path -> blobOid` map.
 *
 * Its records are `<mode> <type> <oid>\t<path>`, one field more than
 * `ls-files -s`, hence the separate parser rather than a shared one with a
 * positional argument nobody would get right twice.
 */
export function parseLsTree(output) {
  const map = {};
  for (const record of output.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [, type, oid] = record.slice(0, tab).split(/\s+/);
    const path = record.slice(tab + 1);
    if (type === 'blob' && oid && path) map[path] = oid;
  }
  return map;
}

// ─── the territorial snapshot (plan-738 §2.4) ────────────────────────────
//
// One rule, in one sentence: **we deliver the application; your projects are
// yours.** Everything outside `projects/` is replaced in full at every delivery.
// `projects/` is seeded once, at the first delivery, and afterwards written only
// when a human names a folder with `--projects` and confirms what that destroys.
//
// This replaced a three-zone glob model with a per-file three-way merge,
// conflict sidecars and a delivery report. The model was not wrong so much as
// unaffordable: no customer repository ever carried a single file it protected
// (`git ls-tree` against all three, 2026-09-03), and the protection came from
// ~600 lines of merge engine that had to be right at every future delivery.
// Git already does this: disjoint paths, a pull-merge, a history.

//! A leftover conflict sidecar from the pre-738 merge (`a.vendor-6.3.0.glb`).
//! Loose on purpose, exactly as the matcher it replaces was: the version segment
//! may itself contain dots and nothing delimits it from the extension.
const SIDECAR_NAME = /\.vendor-[0-9][0-9A-Za-z.+_-]*$/;

//! The project folders this delivery carries, read off the staging tree.
function stagedProjectFolders(staged) {
  const root = join(staged, 'projects');
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * Removes the conflict sidecars an earlier delivery parked in the customer's
 * project folders (F11).
 *
 * They sit under `projects/`, i.e. in customer territory, so the core replace
 * never reaches them — but they are vendor-produced by construction and were
 * only ever a copy of something we shipped, so nothing of the customer's is at
 * risk. It stays here as a standing safety net rather than a one-off migration:
 * after the first run the glob matches nothing, so a second run is a no-op.
 */
function removeVendorSidecars(projectsRoot) {
  if (!existsSync(projectsRoot)) return [];
  const removed = [];
  walk(projectsRoot, (absolute, rel, entry) => {
    if (entry.isDirectory()) return entry.name !== '.git' && !isNonDeliveredBuildDir(entry);
    if (!SIDECAR_NAME.test(entry.name)) return;
    rmSync(absolute, { force: true });
    removed.push(`projects/${toPosix(rel)}`);
  });
  return removed.sort();
}

/**
 * Answers "has this repository ever received a delivery?" from Git, not from a
 * file (§2.4.5).
 *
 * The tag scan is the point. Reading the tag NAME out of `delivery-manifest.json`
 * — the pre-738 behaviour — is one indirection too many: a delivery whose branch
 * push landed and whose tag push did not leaves a manifest naming a tag that does
 * not exist, and "no baseline" then reads as "first delivery", which would seed
 * every project folder over the customer's work. Asking Git which
 * `refs/tags/delivery/*` actually exist cannot make that mistake.
 *
 * `baselineTag` keeps exactly its pre-738 meaning for its one consumer, the tier
 * gate (`readBaselineSourceInventory`): the manifest's own tag when it is really
 * there, and otherwise the most recent delivery tag that is.
 */
/**
 * The baseline tag of a customer repository, from the delivery tags that really exist
 * (newest first) and the tag its HEAD manifest names: the named one when it exists, otherwise
 * the newest. Pure, so the full clone ({@link detectDeliveryBaseline}) and the bare release-check
 * read ({@link readRemoteBaselineInventory}) cannot disagree (plan-679 Phase 4).
 */
export function selectBaselineTag(tags, namedTag) {
  return namedTag && tags.includes(namedTag) ? namedTag : (tags[0] ?? null);
}

/**
 * Reads the private-source inventory of a customer repository's delivery baseline WITHOUT a
 * full clone and without writing anything to the remote (plan-679 Phase 4, reused by plan-480
 * Phase 3).
 *
 * A bare, blob-filtered clone into a temp directory: refs and trees only, then exactly the blobs
 * `git show` needs — the HEAD manifest (which names the baseline tag) and the baseline tag's
 * manifest. Everything is removed again in `finally`, also on a timeout.
 *
 * Returns `{ remoteEmpty, untagged, baselineTag, inventory, damage }`:
 *  - empty remote or no delivery tag -> `inventory: null` (not gated, like the push path);
 *  - a baseline tag without a readable manifest -> `damage` set (the release check treats it as
 *    fatal: without a baseline the approval list cannot be right).
 * A failing or hanging remote throws (timeout `timeoutMs`).
 */
export function readRemoteBaselineInventory(remote, options = {}) {
  const timeoutMs = options.timeoutMs ?? 180_000;
  const tmpBase = resolve(options.tmpBase ?? process.env.RV_DELIVER_TMP ?? tmpdir());
  mkdirSync(tmpBase, { recursive: true });
  const dir = mkdtempSync(join(tmpBase, 'rv-baseline-'));
  const run = (args, { allowFailure = false } = {}) => {
    try {
      return execFileSync('git', args, {
        cwd: dir, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      });
    } catch (error) {
      if (error?.code === 'ETIMEDOUT' || error?.signal === 'SIGTERM') {
        throw new Error(`Reading the delivery baseline of ${remote} timed out after ${Math.round(timeoutMs / 1000)} s.`);
      }
      if (allowFailure) return null;
      const detail = String(error?.stderr ?? error?.message ?? error).trim().split(/\r?\n/).slice(-3).join(' | ');
      throw new Error(`Reading the delivery baseline of ${remote} failed: ${detail}`);
    }
  };
  try {
    run(['clone', '--bare', '--filter=blob:none', '--no-checkout', '--quiet', remote, '.']);
    const remoteEmpty = run(['rev-parse', '--verify', 'HEAD'], { allowFailure: true }) === null;
    if (remoteEmpty) return { remoteEmpty: true, untagged: false, baselineTag: null, inventory: null, damage: null };
    const listed = run(['tag', '-l', 'delivery/*', '--sort=-refname', '--sort=-creatordate'], { allowFailure: true });
    const tags = (listed ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    let named = null;
    const headManifest = run(['show', 'HEAD:delivery-manifest.json'], { allowFailure: true });
    if (headManifest !== null) {
      try { named = readDeliveryManifest(JSON.parse(headManifest)).baselineTag; } catch { named = null; }
    }
    const baselineTag = selectBaselineTag(tags, named);
    if (!baselineTag) return { remoteEmpty: false, untagged: true, baselineTag: null, inventory: null, damage: null };
    const text = run(['show', `${baselineTag}:delivery-manifest.json`], { allowFailure: true });
    if (text === null) {
      return { remoteEmpty: false, untagged: false, baselineTag, inventory: parseBaselineSourceInventory(''),
        damage: `the baseline tag ${baselineTag} carries no delivery-manifest.json` };
    }
    return { remoteEmpty: false, untagged: false, baselineTag, inventory: parseBaselineSourceInventory(text), damage: null };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function detectDeliveryBaseline(clone) {
  const remoteEmpty = gitIn(clone, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true }) === null;
  // Two sort keys: the later option is the primary one, so this is "newest
  // first, ties broken by name" — deterministic even for two tags on one commit.
  const listed = remoteEmpty ? null
    : gitIn(clone, ['tag', '-l', 'delivery/*', '--sort=-refname', '--sort=-creatordate'], { allowFailure: true });
  const tags = (listed ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const named = readCloneDeliveryManifest(clone).baselineTag;
  const baselineTag = selectBaselineTag(tags, named);
  // `firstDelivery` means SEED EVERYTHING, so it is tied to an empty remote and
  // to nothing else. A repository that has content but carries no delivery tag is
  // a different animal — see `untagged` — and used to be folded in here, which is
  // how a customer whose tags were never pushed (or were pruned) had every one of
  // their edited project folders replaced by a delivery that believed it was the
  // first one.
  const untagged = !remoteEmpty && tags.length === 0;
  return { remoteEmpty, tags, untagged, firstDelivery: remoteEmpty, baselineTag };
}

/**
 * Resolves what `--projects` was asked for against what may be asked for.
 *
 * `all` means every VENDOR project of this delivery plus the demo — never
 * "everything in `projects/`". A folder the customer created there is not ours
 * to snapshot, and no spelling of this flag can reach it.
 *
 * Matching is case-sensitive, and a case-only miss says so by name: `Contoso` is a
 * real project and `contoso` is a real customer slug, so silently accepting either
 * spelling would one day replace a folder nobody named.
 */
export function resolveRequestedProjects(requested, available) {
  const known = [...new Set([...(available ?? []), DEMO_PROJECT_FOLDER])].sort();
  const names = (Array.isArray(requested) ? requested : [requested]).filter(Boolean);
  if (names.includes('all')) {
    if (names.length > 1) {
      throw new Error(`--projects: "all" cannot be combined with individual names (got ${names.join(', ')}).`);
    }
    return known;
  }
  const resolved = [];
  for (const name of names) {
    if (known.includes(name)) {
      if (!resolved.includes(name)) resolved.push(name);
      continue;
    }
    const spelled = known.find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    if (spelled) {
      throw new Error(`--projects: unknown project "${name}" — did you mean "${spelled}"? `
        + 'Project names are matched case-sensitively.');
    }
    throw new Error(`--projects: unknown project "${name}". This delivery carries: ${known.join(', ')}. `
      + '"all" means every vendor project of this delivery plus the demo, never a folder of your own under projects/.');
  }
  return resolved;
}

/**
 * Shows what a `--projects` replace would destroy — **before** it destroys it.
 *
 * The order is the whole safety function (§2.5). `diffTrees` compares the two
 * directories on disk, so it has to see the clone as the customer left it; run
 * after `applySnapshot`, the same call would compare the new content against
 * itself, report nothing, and look exactly like a clean delivery.
 *
 * Only `~` (would be replaced) and `-` (would be deleted) are listed. A `+` is
 * something we are about to add and destroys nothing, so putting it in front of
 * a confirmation prompt would only dilute the list that matters.
 */
export function previewProjectReplace(stagedRoot, cloneRoot, names, { log = console.log } = {}) {
  const staged = resolve(stagedRoot);
  const clone = resolve(cloneRoot);
  const projects = [];
  let total = 0;
  for (const name of names) {
    const diff = diffTrees(join(clone, 'projects', name), join(staged, 'projects', name));
    const affected = diff.changed.length + diff.removed.length;
    total += affected;
    projects.push({ name, diff, affected });
    if (affected === 0) {
      log(`[projects] ${name}: identisch mit dem Lieferstand — nichts wird ueberschrieben.`);
      continue;
    }
    log(`[projects] ${name}: ${affected} Datei(en) im Kundenrepository werden ersetzt oder geloescht`);
    printDiff(`[projects] ${name}`, diff, {
      log,
      include: ['changed', 'removed'],
      removedNote: '   (verschwindet im Kundenrepository)',
    });
  }
  return { projects, total };
}

//! Thrown when a `--projects` replace was neither confirmed nor forced. Carries the
//! exit code F4 pins: 1 = "differences were shown and nobody said yes", never 2.
export class ProjectReplaceAbort extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProjectReplaceAbort';
    this.exitCode = 1;
  }
}

//! Reads one line from stdin synchronously. Only ever reached on a TTY, where a
//! human is by definition there to answer; a pipe or a CI runner takes the
//! non-interactive path above it and aborts instead of blocking for ever.
function promptLine(question) {
  process.stdout.write(question);
  const buffer = Buffer.alloc(256);
  try {
    const bytes = readSync(0, buffer, 0, buffer.length, null);
    return buffer.subarray(0, bytes).toString('utf8').trim();
  } catch {
    return '';
  }
}

/**
 * The gate in front of a destructive `--projects` replace, after the
 * `assertPrivateSourceInventory` pattern: list, then stop, then name the flag.
 *
 * Three outcomes and they are the exit codes of F4: nothing would be destroyed
 * (0, no prompt at all — the common case must not train anyone to type "yes"),
 * confirmed or `--force` (0), or shown and not confirmed (1).
 */
export function confirmProjectReplace(preview, {
  force = false, log = console.log,
  interactive = process.stdin.isTTY === true, ask = promptLine,
} = {}) {
  if (preview.total === 0) return { confirmed: true, reason: 'no-deviation' };
  if (force) {
    log(`[projects] --force: ${preview.total} Datei(en) werden ohne Rueckfrage ersetzt/geloescht.`);
    return { confirmed: true, reason: 'force' };
  }
  if (interactive) {
    const answer = ask(`[projects] ${preview.total} Datei(en) im Kundenrepository ueberschreiben? [yes/no] `).toLowerCase();
    if (answer === 'yes' || answer === 'ja') return { confirmed: true, reason: 'interactive' };
  }
  throw new ProjectReplaceAbort(
    `${preview.total} file(s) in the customer repository would be replaced or deleted by --projects `
    + `${preview.projects.map((entry) => entry.name).join(', ')}, and nobody confirmed it.\n`
    + '  Review the list above, then re-run with --force to apply it unattended.');
}

/**
 * Writes one delivery into a freshly cloned customer repository (§2.4).
 *
 * Three writes, in this order, and nothing else:
 *
 *   1. **The core** — everything except `.git/` and `projects/` is deleted and
 *      re-copied from the staging tree. Delete-then-copy, never a file sync: a
 *      case-only rename and a file↔folder swap both survive it on Windows, and
 *      neither survives a per-file update.
 *   2. **`projects/`** — seeded whole only when the remote is EMPTY (per folder,
 *      with the same delete-then-copy), and afterwards written only for the
 *      folders `--projects` named. A repository that has content but no
 *      `delivery/*` tag is not a first delivery: only the folders genuinely
 *      absent from it are seeded, the rest need `--projects` like any other.
 *      Every other folder under `projects/`, ours or the customer's, is not
 *      read, not written and not reported.
 *   3. **Sidecars** — the leftovers of the pre-738 merge are removed (F11).
 *
 * **Only ever call this on a fresh `git clone` temp directory.** Verified, not
 * assumed: on a working checkout step 1 would delete untracked local work.
 *
 * Nothing is pushed here. The caller pushes after this returns, so an abort
 * halfway through leaves the customer repository exactly as it was.
 *
 * @param options.version          viewer version; names the delivery tag
 * @param options.replaceProjects  project folders to replace as an exact snapshot
 */
export function applySnapshot(stagedRoot, cloneRoot, options = {}) {
  const staged = resolve(stagedRoot);
  const clone = resolve(cloneRoot);
  const version = options.version;
  const requested = options.replaceProjects ?? [];
  const log = options.log ?? console.log;
  const skipBuildDirs = (_rel, entry) => !isNonDeliveredBuildDir(entry);

  if (!existsSync(join(clone, '.git'))) throw new Error(`applySnapshot needs a git clone, but ${clone} has no .git.`);
  // A dirty tree here means this is not a fresh clone, and the core deletion
  // loop would take local work with it.
  const status = gitIn(clone, ['status', '--porcelain', '--untracked-files=all', '--', '.', ':!extensions', ':!extensions/**']);
  if (status.trim()) {
    throw new Error('applySnapshot requires a clean, freshly cloned working tree; '
      + `${clone} has local modifications and would lose them.`);
  }

  const { remoteEmpty, firstDelivery, untagged, baselineTag } = detectDeliveryBaseline(clone);
  const stagedProjects = stagedProjectFolders(staged);

  // Validated BEFORE the first deletion. An unknown name must never become a
  // delete candidate, and a folder we would replace with nothing is a deletion
  // wearing an update's clothes.
  if (!firstDelivery) {
    for (const name of requested) {
      if (!stagedProjects.includes(name)) {
        throw new Error(`--projects names "${name}", which this delivery does not carry `
          + `(staged: ${stagedProjects.join(', ') || 'none'}). Refusing to replace a folder with nothing.`);
      }
    }
  } else if (requested.length) {
    // Not an error: `deliver-release` runs across customers whose repositories
    // are in different states, and a seed writes every folder anyway (§2.4.4).
    log(`[snapshot] WARNING: --projects ${requested.join(', ')} ignored — this is the FIRST delivery into `
      + 'this repository, and the seed writes every project folder regardless.');
  }

  // ── 1. The core: everything outside projects/ ─────────────────────────
  // The customer's licence-policy file (plan-544 F3) lives in the core tree but belongs to the
  // customer: saved before the core is wiped and restored after the copy, never overwritten.
  const customerPolicyPath = join(clone, 'realvirtual-web', ...CUSTOMER_POLICY_FILE.split('/'));
  const customerPolicy = existsSync(customerPolicyPath) ? readFileSync(customerPolicyPath) : null;
  for (const entry of readdirSync(clone, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'projects' || entry.name === 'extensions') continue;
    rmSync(join(clone, entry.name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  copyTree(staged, clone, (rel, entry) => rel !== 'extensions' && !rel.startsWith('extensions/') && rel !== '.git' && !rel.startsWith('.git/')
    && !isNonDeliveredBuildDir(entry, rel)
    // `projects/` itself is traversed only so `projects/.gitkeep` can be copied:
    // it makes the customer-owned folder exist in a repository that cannot carry
    // an empty directory. Everything below it is decided in step 2.
    && (!rel.startsWith('projects/') || rel === 'projects/.gitkeep'));
  if (customerPolicy) {
    mkdirSync(dirname(customerPolicyPath), { recursive: true });
    writeFileSync(customerPolicyPath, customerPolicy);
  }

  // ── 2. projects/ — the customer's territory ───────────────────────────
  const seeded = [];
  const replaced = [];
  // A repository with content but no delivery tag (`untagged`) is NOT a seed.
  // Its project folders may already carry the customer's work, so only the ones
  // that are genuinely ABSENT are written; everything already there is left to
  // the ordinary `--projects` path, with its preview and its confirmation.
  const absent = untagged
    ? stagedProjects.filter((name) => !existsSync(join(clone, 'projects', name)))
    : [];
  if (untagged) {
    log('[snapshot] WARNING: this repository has content but carries no delivery/* tag. '
      + 'Treating it as an EXISTING delivery, not a first one: the tags were probably never '
      + 'pushed or have been deleted. Verify the delivery history before you trust the tier gate.');
    if (absent.length) {
      log(`[snapshot] projects/ missing here and therefore seeded: ${absent.join(', ')}`);
    }
    const untouched = stagedProjects.filter((name) => !absent.includes(name) && !requested.includes(name));
    if (untouched.length) {
      log(`[snapshot] projects/ left alone (name them with --projects to replace): ${untouched.join(', ')}`);
    }
  }
  const toSeed = firstDelivery ? stagedProjects : absent;
  // A folder that is being seeded is not also being replaced — there is nothing
  // there to replace, and reporting it twice would make the summary lie.
  const toReplace = firstDelivery ? [] : requested.filter((name) => !toSeed.includes(name));
  for (const name of [...toSeed, ...toReplace]) {
    rmSync(join(clone, 'projects', name), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    copyTree(join(staged, 'projects', name), join(clone, 'projects', name), skipBuildDirs);
    (toSeed.includes(name) ? seeded : replaced).push(name);
  }

  // ── 3. Sidecars left behind by the pre-738 merge (F11) ────────────────
  const sidecarsRemoved = removeVendorSidecars(join(clone, 'projects'));

  return {
    version,
    generatedAt: new Date().toISOString(),
    remoteEmpty,
    firstDelivery,
    untagged,
    baselineTag,
    seeded,
    replaced,
    sidecarsRemoved,
  };
}

// ─── CHANGELOG.md — the approved release notes (plan-679 Phase 5/6) ──────
//
// The format is guaranteed by the /release-web gate (and validated again by
// Documentation/web/scripts/validate-changelog.mjs in the docs repo, which is not imported from
// here): `## Unreleased`, then one `## X.Y.Z — YYYY-MM-DD` section per release, newest first,
// each with bold block headings (`**New**`, `**Improved**`, `**Fixed**`, `**Internal**`).

const CHANGELOG_SECTION = /^## (?:(Unreleased)|(\d+\.\d+\.\d+)(?:\s+[—-]\s+(\S+))?)\s*$/;

function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/**
 * Splits a CHANGELOG into its preamble and `##` sections, keeping every byte: `heading` is the
 * heading line, `body` everything up to the next `##` line (both with their line endings), so
 * `preamble + sections.map(s => s.heading + s.body).join('')` is the input again.
 */
export function parseChangelogSections(text) {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const sections = [];
  let preamble = '';
  let current = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const newline = index < lines.length - 1 ? '\n' : '';
    const match = CHANGELOG_SECTION.exec(line);
    if (match) {
      current = { unreleased: Boolean(match[1]), version: match[2] ?? null, date: match[3] ?? null, heading: line + newline, body: '' };
      sections.push(current);
    } else if (current) current.body += line + newline;
    else preamble += line + newline;
  }
  return { preamble, sections };
}

//! Removes the `**Internal**` block of one section body (up to the next bold block heading).
export function stripInternalBlock(body) {
  const out = [];
  let internal = false;
  for (const line of String(body).split('\n')) {
    if (/^\*\*[^*]+\*\*\s*$/.test(line)) internal = /^\*\*Internal\*\*\s*$/.test(line);
    if (!internal) out.push(line);
  }
  return out.join('\n');
}

//! Whitespace-normalised form of a release-notes text, for the approval comparison.
export function normalizeReleaseNotes(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').split('\n').map((line) => line.replace(/\s+$/, ''))
    .join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * The customer-facing release notes of every release in `(fromVersion, toVersion]`, newest first,
 * without the `**Internal**` blocks — what the delivery commit body carries (plan-679 F7 / A6).
 *
 * `fromVersion` null (first delivery, v1 manifest) or equal to `toVersion` (a corrected re-delivery
 * of the same version): only the `toVersion` section. Returns '' when the CHANGELOG has no section
 * in the range; the caller decides whether that is an error (release path) or a fallback.
 */
export function releaseNotesFromChangelog(text, fromVersion, toVersion) {
  const { sections } = parseChangelogSections(text);
  const only = !fromVersion || compareVersions(fromVersion, toVersion) >= 0;
  const picked = sections.filter((section) => section.version
    && compareVersions(section.version, toVersion) <= 0
    && (only ? compareVersions(section.version, toVersion) === 0 : compareVersions(section.version, fromVersion) > 0));
  return picked.map((section) => {
    const body = normalizeReleaseNotes(stripInternalBlock(section.body));
    return body ? `${section.heading.trim()}\n\n${body}` : '';
  }).filter(Boolean).join('\n\n');
}

//! {@link releaseNotesFromChangelog} on the core checkout's CHANGELOG.md ('' when there is none).
export function releaseNotesBetween(coreRoot, fromVersion, toVersion) {
  const path = join(resolve(coreRoot), 'CHANGELOG.md');
  if (!existsSync(path)) return '';
  return releaseNotesFromChangelog(readFileSync(path, 'utf8'), fromVersion, toVersion);
}

//! The version a baseline tag `delivery/<version>` names, or null.
export function versionOfBaselineTag(tag) {
  const match = /^delivery\/(\d+\.\d+\.\d+)$/.exec(String(tag ?? ''));
  return match ? match[1] : null;
}

/**
 * True-or-reason check that a release commit promoted `## Unreleased` into exactly the APPROVED
 * section and changed nothing else of the CHANGELOG (plan-679 Gate R2 finding 1): `## Unreleased`
 * empty afterwards, one new `## <version> — <date>` section directly below it whose text equals the
 * approved text (whitespace-normalised), every older section byte-identical. Returns `null` when
 * the promotion is exactly that, else the reason.
 */
export function changelogPromotionProblem(before, after, version, approvedText) {
  const old = parseChangelogSections(before);
  const next = parseChangelogSections(after);
  if (old.preamble !== next.preamble) return 'the CHANGELOG preamble changed';
  const [unreleased, added, ...rest] = next.sections;
  if (!unreleased?.unreleased) return 'the CHANGELOG does not start with "## Unreleased"';
  if (normalizeReleaseNotes(unreleased.body) !== '') return '"## Unreleased" is not empty after the release commit';
  if (!added || added.version !== version || !added.date) return `the section directly below "## Unreleased" is not "## ${version} — <date>"`;
  if (normalizeReleaseNotes(added.body) !== normalizeReleaseNotes(approvedText)) {
    return `the ${version} section differs from the approved release notes`;
  }
  const olderBefore = old.sections.filter((section) => !section.unreleased);
  if (rest.length !== olderBefore.length) return 'older CHANGELOG sections were added or removed';
  for (let index = 0; index < rest.length; index++) {
    if (rest[index].heading + rest[index].body !== olderBefore[index].heading + olderBefore[index].body) {
      return `the older section "${olderBefore[index].heading.trim()}" changed`;
    }
  }
  return null;
}

//! Renders the customer-facing change summary between the previously delivered core commit
//! and HEAD. Only feat/fix subjects are listed — wip/chore/merge/test noise stays internal,
//! and the conventional-commit type and scope are stripped so the customer reads plain text.
//! Returns '' whenever the range cannot be resolved; the caller then keeps the bare header.
export function deliveryChangelog(coreRoot, previousCoreCommit, { limit = 25 } = {}) {
  if (typeof previousCoreCommit !== 'string' || !/^[0-9a-f]{7,40}$/i.test(previousCoreCommit)) return '';
  const cwd = resolve(coreRoot);
  let subjects;
  try {
    // The previous commit is unreachable after a history rewrite or a shallow core clone.
    execFileSync('git', ['cat-file', '-e', `${previousCoreCommit}^{commit}`], { cwd, stdio: 'ignore' });
    subjects = execFileSync('git', ['log', '--no-merges', '--format=%s', `${previousCoreCommit}..HEAD`], { cwd, encoding: 'utf8' })
      .split(/\r?\n/).filter(Boolean);
  } catch {
    return '';
  }
  const features = [];
  const fixes = [];
  const seen = new Set();
  for (const subject of subjects) {
    const match = /^(feat|fix)(?:\([^)]*\))?!?:\s*(.+)$/.exec(subject.trim());
    if (!match) continue;
    const text = match[2].trim();
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    (match[1] === 'feat' ? features : fixes).push(text);
  }
  const section = (title, entries) => {
    if (!entries.length) return [];
    const shown = entries.slice(0, limit).map((entry) => `- ${entry}`);
    if (entries.length > limit) shown.push(`- ... and ${entries.length - limit} more`);
    return [`${title}:`, ...shown, ''];
  };
  const body = [...section('New features', features), ...section('Fixes', fixes)];
  if (!body.length) return '';
  return [`Changes since core ${previousCoreCommit.slice(0, 8)}:`, '', ...body].join('\n').trimEnd();
}

/**
 * Creates the reproducibility manifest written into each customer workspace.
 *
 * With `projects` it becomes a v2 manifest and names `baselineTag` — the tag this
 * delivery is about to set, which the NEXT delivery reads back as its merge basis
 * (§2.4). Without it the v1 shape is returned unchanged, so every caller that does
 * not merge (and the existing tests) sees exactly what it saw before.
 *
 * What is deliberately absent: a per-file hash map. The customer repository already
 * keeps a complete hash tree — its own history.
 */
export function createDeliveryManifest({ core, privateRepo, profile, connect, projectRoot, viewerVersion, plasticChangeset = null, projects = null, privateSources = null, compression = null, workspaceRoot = null }) {
  const base = {
    viewerVersion,
    plasticChangeset: Number.isInteger(plasticChangeset) ? plasticChangeset : null,
    coreCommit: core.commit,
    privateCommit: privateRepo.commit,
    // `null` for a projectless delivery: there is no project tree to hash, and a
    // hash of "nothing" would read as a real one (plan-434 Phase 4).
    projectTreeSha256: projectRoot ? hashTree(projectRoot) : null,
    profile: { tier: profile.tier, restrictedFeatures: [...(profile.restrictedFeatures ?? [])] },
    generatedAt: new Date().toISOString(),
    connect,
  };
  // The inventory the NEXT delivery diffs against (§2.4). Omitted when the caller has
  // none, so the v1 shape and every existing test stay byte-identical.
  if (privateSources) base.privateSources = privateSources;
  if (compression) base.compression = documentCompressionProvenance(compression, workspaceRoot);
  return projects ? withDeliveryBaseline(base, { version: viewerVersion, projects }) : base;
}

// ─── private-source inventory + tier diff gate (plan-434 §2.4) ───────────
//
// The default tier is `commercial`, so a NEW private file ships to every customer
// unless someone writes a rule. That is the right default for a product, and the
// wrong one for a mistake: nothing else in the pipeline would notice. The gate
// closes exactly that gap — it does not judge content, it only asks whether a path
// under `realvirtual-web-pro/src/` has ever been delivered to THIS customer before.

const PRIVATE_SOURCE_PREFIX = 'realvirtual-web-pro/src';

//! Hash over the sorted path list — an integrity check of the INVENTORY, not of the
//! files. File contents are already covered by the customer repository's own history.
export function inventoryDigest(paths) {
  return createHash('sha256').update([...paths].sort().join('\n')).digest('hex');
}

//! Collects every staged private source path, sorted, with its inventory digest.
export function collectPrivateSourceInventory(workspaceRoot) {
  const root = join(workspaceRoot, ...PRIVATE_SOURCE_PREFIX.split('/'));
  const paths = [];
  if (existsSync(root)) {
    walk(root, (_absolute, rel, entry) => {
      if (entry.isFile()) paths.push(`${PRIVATE_SOURCE_PREFIX}/${toPosix(rel)}`);
    });
  }
  paths.sort();
  return { count: paths.length, sha256: inventoryDigest(paths), paths };
}

/**
 * Normalises the `privateSources` block of a baseline delivery manifest.
 *
 * `null` in means "no baseline at all" (first delivery) and comes straight back out.
 * Anything present but unusable — unparsable JSON, a manifest from before this block
 * existed, a list that disagrees with its own digest — returns an EMPTY, untrusted
 * inventory. That is deliberate: every current path then reads as new, so the
 * delivery fails closed and asks instead of guessing what was shipped last time.
 */
export function parseBaselineSourceInventory(baseline) {
  if (baseline === null || baseline === undefined) return null;
  let raw = baseline;
  if (typeof baseline === 'string') {
    try {
      raw = JSON.parse(baseline);
    } catch {
      return { paths: [], trusted: false, reason: 'the baseline delivery-manifest.json is not readable JSON' };
    }
  }
  const block = raw && typeof raw === 'object' ? raw.privateSources : null;
  if (!block || typeof block !== 'object' || !Array.isArray(block.paths)
      || block.paths.some((path) => typeof path !== 'string')) {
    return { paths: [], trusted: false, reason: 'the baseline delivery-manifest.json carries no privateSources inventory' };
  }
  const paths = [...block.paths].sort();
  if (block.sha256 !== inventoryDigest(paths)
      || (block.count !== undefined && block.count !== paths.length)) {
    return { paths: [], trusted: false, reason: 'the baseline privateSources inventory does not match its own sha256' };
  }
  return { paths, trusted: true, reason: null };
}

//! Pure set difference between the baseline and the staged inventory. A rename is an
//! add plus a delete; only the add side is ever gated.
export function diffPrivateSourceInventory(baseline, current) {
  if (baseline === null || baseline === undefined) {
    return { gated: false, trusted: true, reason: null, added: [], removed: [] };
  }
  const before = new Set(baseline.paths);
  const after = new Set(current.paths);
  return {
    gated: true,
    trusted: baseline.trusted !== false,
    reason: baseline.reason ?? null,
    added: current.paths.filter((path) => !before.has(path)),
    removed: baseline.paths.filter((path) => !after.has(path)),
  };
}

/**
 * The gate itself. New paths abort the delivery by name unless `acceptNew` was passed;
 * disappearing paths are reported and never block — dropping a file is always the
 * safe direction. Returns the diff so the caller can log the removals.
 */
export function assertPrivateSourceInventory(baseline, current, { acceptNew = false, approved = null } = {}) {
  const diff = diffPrivateSourceInventory(baseline, current);
  // plan-679 Phase 4: the release path passes the APPROVED list (from the release-notes
  // approval) instead of the blanket flag. Every added path must be on it; an approved path
  // that no longer arrives is information only.
  if (Array.isArray(approved)) {
    const allowed = new Set(approved);
    const notApproved = diff.gated ? diff.added.filter((path) => !allowed.has(path)) : [];
    const arriving = new Set(diff.added);
    diff.approvedUnused = approved.filter((path) => !arriving.has(path)).sort();
    if (!notApproved.length) return diff;
    throw new Error([
      `${notApproved.length} private source file(s) would reach this customer for the first time `
        + 'and are NOT on the approved list:',
      ...notApproved.map((path) => `  + ${path}`),
      'A new release dry-run lists them for approval; nothing else may add to the list.',
    ].join('\n'));
  }
  if (!diff.gated || !diff.added.length || acceptNew) return diff;
  throw new Error([
    `${diff.added.length} private source file(s) would reach this customer for the first time`
      + (diff.trusted ? ':' : ` (${diff.reason}; the whole delivery is treated as new):`),
    ...diff.added.map((path) => `  + ${path}`),
    'Review them and re-run with --accept-new-private-files if they are meant to ship.',
  ].join('\n'));
}

//! Reads the baseline inventory out of a customer clone. Returns `null` when the
//! customer has no baseline tag yet, so the first delivery is never gated.
export function readBaselineSourceInventory(clone, baselineTag) {
  if (!baselineTag) return null;
  const text = gitIn(clone, ['show', `${baselineTag}:delivery-manifest.json`], { allowFailure: true });
  // The tag exists but carries no manifest: that is damage, not a first delivery.
  return parseBaselineSourceInventory(text ?? '');
}

//! One line per territory, for the delivery CLI (§3). Deliberately short: the
//! interesting output of a delivery is now the `--projects` preview, and a
//! standard delivery has nothing to say about `projects/` except that it did
//! not touch it.
export function formatSnapshotSummary(snapshot) {
  const lines = [`[snapshot] core replaced in full (viewer ${snapshot.version})`];
  if (snapshot.seeded.length) {
    // Seeding happens on a first delivery and, folder by folder, in the untagged
    // case — where the repository is NOT new and saying so would be a lie.
    lines.push(snapshot.firstDelivery
      ? `[snapshot] projects/ seeded — first delivery into this repository: ${snapshot.seeded.join(', ')}`
      : `[snapshot] projects/ seeded — these folders did not exist in the customer repository yet: ${snapshot.seeded.join(', ')}`);
  }
  for (const name of snapshot.replaced) {
    lines.push(`[snapshot] projects/${name}: replaced with this delivery's snapshot (--projects)`);
  }
  if (!snapshot.seeded.length && !snapshot.replaced.length) {
    lines.push('[snapshot] projects/ untouched — the customer\'s territory.');
  }
  if (snapshot.sidecarsRemoved.length) {
    lines.push(`[snapshot] ${snapshot.sidecarsRemoved.length} leftover .vendor-* sidecar(s) removed from projects/`);
  }
  return lines.join('\n');
}

/**
 * The paragraph the FIRST delivery under the new model puts in its commit
 * message (F9) — the whole customer communication this change gets.
 *
 * Passive on purpose (Grill decision, 2026-09-03): no customer mail, no
 * announcement. The new README states the rules, and the one commit that
 * changes the rules says so where the customer already looks — in Forgejo, on
 * the commit that arrived.
 *
 * "First" is decided by the manifest that was in the repository before this
 * delivery, so it says itself exactly once and needs no changeover state
 * anywhere: from the second delivery on, the repository already carries v3.
 */
export function changeoverCommitNote(previousManifestVersion, snapshot = null) {
  if (Number.isInteger(previousManifestVersion) && previousManifestVersion >= DELIVERY_MANIFEST_VERSION) return '';
  const lines = [
    'Neues Liefermodell ab dieser Auslieferung.',
    '',
    'Wir liefern die Anwendung: alles ausserhalb von projects/ wird bei jeder Auslieferung',
    'vollstaendig ersetzt. projects/ gehoert Ihnen — eine Auslieferung schreibt dort nichts,',
    'ausser Sie bitten uns ausdruecklich, ein bestimmtes Projekt zu aktualisieren.',
    '',
    'Damit entfallen der dateiweise Merge, die .vendor-<Version>-Dateien und DELIVERY-REPORT.md.',
    'Zwei Regeln bleiben: committen Sie Ihre Arbeit, bevor Sie pullen — und wir force-pushen nie.',
  ];
  if (snapshot?.sidecarsRemoved?.length) {
    lines.push('', `Aufgeraeumt: ${snapshot.sidecarsRemoved.length} zurueckgebliebene .vendor-Datei(en) aus projects/ entfernt.`);
  }
  return lines.join('\n');
}
