// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Separate vitest config for Node-environment tests.
 *
 * Use case: tests that need Node-only APIs (fs, glob, ESLint instance) and
 * thus cannot run in the Playwright browser-mode used by the default config.
 *
 * Convention: file extension `*.node.test.ts` (vs `*.test.ts` for browser tests).
 *
 * Invocation: `npm run test:node` (see package.json).
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defaultExclude, defineConfig } from 'vitest/config';
import { testLockProgressPlugin } from './scripts/test-progress-reporter.mjs';
import { modelNamesPlugin, pluginSourceMetaPlugin } from './scripts/vite-plugin-bundled-documents.mjs';

// Same @rv-private convention as vite.config.ts: resolve to the private repo
// when present, otherwise to the public stubs (plan-237 — the onshape-url
// node test imports from @rv-private).
const PRIVATE_DIR = [
  resolve(__dirname, '../realvirtual-WebViewer-Private~/src'),
  resolve(__dirname, '../realvirtual-web-pro/src'),
].find((candidate) => existsSync(candidate)) ?? resolve(__dirname, '../realvirtual-WebViewer-Private~/src');
const HAS_PRIVATE = existsSync(PRIVATE_DIR);

// COMMUNITY edition (no private sibling): tests that import private modules can
// never resolve them, so they are excluded here. The list is generated — see
// scripts/gen-private-test-excludes.mjs; the guard test
// tests/private-test-excludes.node.test.ts fails when it drifts.
const PRIVATE_DEPENDENT_TESTS: string[] = HAS_PRIVATE
  ? []
  : JSON.parse(readFileSync(resolve(__dirname, 'tests/private-dependent-tests.json'), 'utf8'));

export default defineConfig({
  // Startup progress for the test lock wrapper + the [test-skips] line (scripts/test-progress-reporter.mjs),
  // appended to whatever reporters config/CLI chose — same plugin as vite.config.ts.
  // The model plugin manager asks for metadata modules (`?rv-model-names`, `?rv-plugin-meta`); without their
  // loaders Vite would load, transform and RUN the plugin module itself.
  plugins: [testLockProgressPlugin(), modelNamesPlugin(), pluginSourceMetaPlugin()],
  // Same build-time flag vite.config.ts defines for the app bundle: node tests
  // that (transitively) import rv-model-plugin-manager need it resolved too.
  define: {
    __RV_STAGES__: '{}',
    __RV_KNOWN_GATES__: '[]',
    __RV_AUDIENCE__: JSON.stringify('customer'),
    __RV_RELEASED_GATES__: '[]',
    __RV_TERMS_GATE__: JSON.stringify('off'),
    __RV_HAS_PRIVATE__: JSON.stringify(HAS_PRIVATE),
    // Node tests run the manager like the dev server does (import.meta.env.DEV is true under vitest).
    __RV_DEV_SERVER__: 'true',
    __RV_EMBED__: 'false',
    __RV_PRIVATE_BUILD__: JSON.stringify(!!process.env.VITE_PRIVATE_BUILD),
    __RV_VERSION__: JSON.stringify(JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8')).version),
  },
  resolve: {
    alias: {
      '@rv': resolve(__dirname, 'src'),
      '@rv-private': HAS_PRIVATE ? PRIVATE_DIR : resolve(__dirname, 'src/private-stubs'),
    },
  },
  test: {
    name: 'node',
    environment: 'node',
    setupFiles: ['./tests/setup/protect-canonical-projects.ts'],
    // Internal ops tooling (Forgejo hub onboarding, CONNECT fetch, Influx
    // provisioning) lives in the private sibling repo so it never reaches the
    // public AGPL remote. Its tests run here when that repo is present; the
    // glob simply matches nothing in a public-only checkout.
    include: ['tests/**/*.node.test.ts', 'tests/sim-rendering-fps-cap.test.ts', '../realvirtual-WebViewer-Private~/tests/**/*.node.test.ts'],
    exclude: [...defaultExclude, ...PRIVATE_DEPENDENT_TESTS],
    pool: 'forks',
    // plan-606: machine-wide test lock. Under `npm run test:node` the wrapper holds it and
    // the guard only checks; a direct `npx vitest run --config vitest.node.config.ts`
    // takes it here. ROOT ONLY — never in a project, never via `extends: true`.
    globalSetup: ['./tests/global-lock-guard.ts'],
  },
});
