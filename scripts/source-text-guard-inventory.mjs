#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Rewrites tests/fixtures/source-text-guard-inventory.json from the tree (plan-2364).
 *
 *   node scripts/source-text-guard-inventory.mjs            # print what would change
 *   node scripts/source-text-guard-inventory.mjs --write    # write the fixture
 *
 * Hand-kept fields survive a rewrite: `role` ('guard' | 'fixture') and `scans` (the files a
 * guard has to read; one file today, several after a split), plus `governs` (block markers).
 * Everything else is measured.
 * Run it in the same commit that re-points a guard or adds one; the test fails until you do.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildInventory } from './lib/source-text-guards.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = resolve(ROOT, 'tests/fixtures/source-text-guard-inventory.json');

const previous = existsSync(FIXTURE) ? JSON.parse(readFileSync(FIXTURE, 'utf8')) : { guards: [] };
const guards = buildInventory(ROOT, previous.guards);
const next = JSON.stringify({
  $note: [
    'Every test, script or config that names src/main.ts, src/core/rv-viewer.ts,',
    'src/core/hmi/ConnectPanel.tsx or src/core/hmi/connect-store.ts as a PATH (plan-2364).',
    'Checked by tests/source-text-guard-inventory.node.test.ts; rewritten by',
    '`node scripts/source-text-guard-inventory.mjs --write`.',
    'role: guard = reads the file or pins its path; fixture = only writes a file of that name into a temp tree.',
    'scans: the files the guard has to read. When code moves out of the target, add the new file here AND in the guard.',
    'anchors: strings the guard pins with toContain(), found in `scans` today. An anchor that is gone means the',
    'construct moved: re-point the guard, then rewrite this file.',
    'assertsAbsence: the guard holds a not.toContain / not.toMatch not proven to read an unrelated file;',
    'such a guard stays green when its code moves;',
    'its control is to put the forbidden construct into each file of `scans` and see it fail.',
    'governs (by hand): positive strings marking the block an absence guard is about. Without them the guard',
    'governs the whole target and has to scan every file the target is split into.',
  ],
  guards,
}, null, 1) + '\n';

if (process.argv.includes('--write')) {
  writeFileSync(FIXTURE, next);
  console.log(`wrote ${guards.length} entries to tests/fixtures/source-text-guard-inventory.json`);
} else {
  const before = new Set(previous.guards.map((g) => `${g.guard}|${g.target}`));
  const after = new Set(guards.map((g) => `${g.guard}|${g.target}`));
  const added = [...after].filter((k) => !before.has(k));
  const removed = [...before].filter((k) => !after.has(k));
  console.log(`${guards.length} entries; ${added.length} new, ${removed.length} gone`);
  for (const k of added) console.log(`  + ${k}`);
  for (const k of removed) console.log(`  - ${k}`);
  if (!existsSync(FIXTURE) || readFileSync(FIXTURE, 'utf8').replace(/\r\n/g, '\n') !== next) console.log('fixture differs; run with --write');
}
