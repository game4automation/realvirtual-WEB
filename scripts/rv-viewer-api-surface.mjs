#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Writes or prints tests/fixtures/rv-viewer-api-surface.json (plan-2364): the public surface of
 * `src/core/rv-viewer.ts` as the TypeScript checker sees it.
 *
 *   node scripts/rv-viewer-api-surface.mjs            # diff against the fixture
 *   node scripts/rv-viewer-api-surface.mjs --write    # rewrite the fixture
 *   node scripts/rv-viewer-api-surface.mjs --print    # print the fixture text to stdout
 *
 * Rewrite it only when the public API is meant to change, and say so in the commit. A move of
 * code behind the facade must leave this file untouched.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readViewerApiSurface, VIEWER_MODULE } from './lib/rv-viewer-api-surface.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE = resolve(ROOT, 'tests/fixtures/rv-viewer-api-surface.json');

const { surface, anyCount, anyEntries, typescript } = readViewerApiSurface(ROOT);
if (anyCount > surface.instance.length / 4) {
  console.error(`${anyCount} of ${surface.instance.length} members resolve to any — imports did not resolve (npm ci missing?)`);
  process.exit(1);
}
if (anyEntries.length) console.error(`entries typed any (declared so, or unresolved): ${anyEntries.join(' | ')}`);
const text = JSON.stringify({
  $note: [
    `Public surface of ${VIEWER_MODULE}, read from the TypeScript checker (plan-2364).`,
    'exports: every export of the module; instance / static: every member of RVViewer that is not private or protected.',
    'Checked by tests/rv-viewer-api-surface.node.test.ts; rewritten by `node scripts/rv-viewer-api-surface.mjs --write`.',
    'A refactoring behind the facade must not change this file.',
  ],
  typescript,
  // Entries whose type is a bare any. Each is declared that way in the source; a new one is an
  // unresolved type until someone has looked.
  anyEntries,
  ...surface,
}, null, 1) + '\n';

if (process.argv.includes('--print')) {
  process.stdout.write(`@@SURFACE-BEGIN@@\n${text}@@SURFACE-END@@\n`);
} else if (process.argv.includes('--write')) {
  writeFileSync(FIXTURE, text);
  console.log(`wrote ${surface.exports.length} exports, ${surface.instance.length} instance and ${surface.static.length} static members`);
} else {
  const same = existsSync(FIXTURE) && readFileSync(FIXTURE, 'utf8').replace(/\r\n/g, '\n') === text;
  console.log(same ? 'surface unchanged' : 'surface differs from the fixture; run with --write if the API change is intended');
  process.exit(same ? 0 : 1);
}
