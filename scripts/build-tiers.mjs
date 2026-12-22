// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * build-tiers.mjs — the three tier builds that arm the build-tier proof in
 * tests/mechanism-tier.node.test.ts (plan-404 T14):
 *
 *   dist-public    VITE_PUBLIC_BUILD=1                 (Community, private stubs)
 *   dist-customer  VITE_PRIVATE_BUILD=1                (Commercial customer build)
 *   dist-internal  VITE_PRIVATE_BUILD=1, RV_INTERNAL=1 (internal tier)
 *
 * `dist/` stays untouched. Each build empties its own outDir, so a stale tier
 * build from an older state can never arm the proof (LOP #762: a dist-customer
 * from 27.11. without the solver made the 06.12. nightly red). Without a
 * Private checkout next to this repo the customer and internal builds would
 * silently fall back to the stubs; they are then skipped and their old outDir is
 * removed, so the test skips loudly instead of testing a wrong build.
 *
 *   node scripts/build-tiers.mjs            # all three
 *   node scripts/build-tiers.mjs customer   # only the named tiers
 *
 * Directories follow the test's overrides RV_DIST_PUBLIC / RV_DIST_CUSTOMER /
 * RV_DIST_INTERNAL. Exit code: the first failing build's code, else 0.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VITE = join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
const PRIVATE = resolve(ROOT, '..', 'realvirtual-WebViewer-Private~');

const TIERS = {
  public: { dir: process.env.RV_DIST_PUBLIC || 'dist-public', env: { VITE_PUBLIC_BUILD: '1' }, needsPrivate: false },
  customer: { dir: process.env.RV_DIST_CUSTOMER || 'dist-customer', env: { VITE_PRIVATE_BUILD: '1' }, needsPrivate: true },
  internal: { dir: process.env.RV_DIST_INTERNAL || 'dist-internal', env: { VITE_PRIVATE_BUILD: '1', RV_INTERNAL: '1' }, needsPrivate: true },
};
// Tier switches are cleared first, so a variable from the caller's shell cannot leak into another tier.
const SWITCHES = ['VITE_PUBLIC_BUILD', 'VITE_PRIVATE_BUILD', 'RV_INTERNAL'];

const requested = process.argv.slice(2);
const unknown = requested.filter((name) => !Object.hasOwn(TIERS, name));
if (unknown.length) {
  console.error(`[build-tiers] unknown tier: ${unknown.join(', ')} (known: ${Object.keys(TIERS).join(', ')})`);
  process.exit(2);
}

for (const name of requested.length ? requested : Object.keys(TIERS)) {
  const tier = TIERS[name];
  const outDir = resolve(ROOT, tier.dir);
  if (tier.needsPrivate && !existsSync(PRIVATE)) {
    rmSync(outDir, { recursive: true, force: true });
    console.warn(`[build-tiers] ${name}: no Private checkout at ${PRIVATE}; skipped, ${tier.dir} removed.`);
    continue;
  }
  const env = { ...process.env };
  for (const key of SWITCHES) delete env[key];
  Object.assign(env, tier.env);
  const started = Date.now();
  console.log(`[build-tiers] ${name} -> ${tier.dir}`);
  const result = spawnSync(process.execPath, [VITE, 'build', '--outDir', tier.dir, '--emptyOutDir'], { cwd: ROOT, env, stdio: 'inherit' });
  if (result.status !== 0) {
    // A half-written outDir must not arm the proof either.
    rmSync(outDir, { recursive: true, force: true });
    console.error(`[build-tiers] ${name} failed (exit ${result.status ?? result.signal}); ${tier.dir} removed.`);
    process.exit(result.status || 1);
  }
  console.log(`[build-tiers] ${name} done in ${Math.round((Date.now() - started) / 1000)} s`);
}
