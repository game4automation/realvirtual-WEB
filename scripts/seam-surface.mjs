#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The versioned seam surface (plan-2673, plan-2598 2.4a): tests/fixtures/seam-surface.json.
 *
 *   node scripts/seam-surface.mjs            # check: surface, journal, profiles, merge base, scanner
 *   node scripts/seam-surface.mjs --write    # rewrite surface/typescript/anyEntries (hand-kept parts stay)
 *   node scripts/seam-surface.mjs --print    # print the generated fixture text
 *   node scripts/seam-surface.mjs --scan     # list the scanner hits and their classification
 *
 * --write refuses a changed surface whose version did not rise against the merge base: raise
 * "version", append a versions[] entry {version, plan, approvedBy, reason, date}, then --write.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FIXTURE_REL, ROOT, checkFixture, classifiedHits, fixtureAtMergeBase, fixtureText, guard, readSeamSurface,
  scanRegistrationPoints, writeRefusal,
} from './lib/seam-surface.mjs';

export function main({ root = ROOT, args = process.argv.slice(2) } = {}) {
  const path = resolve(root, FIXTURE_REL);
  const onDisk = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;

  if (args.includes('--scan')) {
    const scan = scanRegistrationPoints(root);
    const where = new Map(classifiedHits(onDisk ?? {}).map((c) => [c.hit, `${c.list} ${c.id}`]));
    for (const h of scan.hits) console.log(`${h}\t${where.get(h) ?? 'UNCLASSIFIED'}`);
    console.log(`${scan.hits.length} hits (private ${scan.privateScanned ? 'scanned' : 'absent'}, ui-surfaces contract ${scan.surfacesScanned ? 'read' : 'absent'})`);
    return 0;
  }

  const generated = readSeamSurface(root);
  if (generated.anyEntries.length) console.error(`entries typed any (declared so, or unresolved): ${generated.anyEntries.join(' | ')}`);
  const text = fixtureText(onDisk, generated);

  if (args.includes('--print')) {
    process.stdout.write(`@@SURFACE-BEGIN@@\n${text}@@SURFACE-END@@\n`);
  } else if (args.includes('--write')) {
    const at = fixtureAtMergeBase(root);
    if (at.status !== 'ok' && at.status !== 'absent' && at.status !== 'no-repo') {
      console.error(`merge base unreadable (${at.status}): ${at.error}; refusing to write`);
      return 1;
    }
    if (at.status === 'no-repo') console.log(`note: no .git at ${root} (export tree) - historical version comparison skipped; local journal structure still checked`);
    const structure = checkFixture(onDisk ?? {}, { root });
    if (structure.length) {
      for (const violation of structure) console.error(violation);
      return 1;
    }
    const base = at.status === 'ok' ? at.json : null;
    const refusal = writeRefusal(base, onDisk, generated);
    if (refusal) {
      console.error(refusal);
      return 1;
    }
    writeFileSync(path, text);
    const m = generated.surface.members;
    console.log(`wrote ${FIXTURE_REL}: ${Object.entries(m).map(([k, l]) => `${k} ${l.length}`).join(', ')}, ${Object.keys(generated.surface.types).length} named types`);
  } else {
    const notes = [];
    const violations = guard({ root, generated, onNote: (n) => notes.push(n) });
    for (const n of notes) console.log(`note: ${n}`);
    for (const v of violations) console.error(v);
    console.log(violations.length ? `${violations.length} violation(s)` : 'seam surface ok');
    return violations.length ? 1 : 0;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
