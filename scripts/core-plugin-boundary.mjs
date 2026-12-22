#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Core growth stop (plan-2617, contract-plugins Rule 10) — CLI.
 *
 *   node scripts/core-plugin-boundary.mjs --check    the complete guard, the same as the test: anchor
 *                                                    integrity (ANCHOR_SHA256), monotonic against the
 *                                                    merge base (git required, fail closed) and the
 *                                                    measurement against anchor + allowlist; exit 1 on a violation.
 *                                                    Without a .git entry at the root (export tree) only the
 *                                                    merge-base comparison is skipped, with a note line
 *   node scripts/core-plugin-boundary.mjs --write    shrink the allowlist: record what was removed, lower
 *                                                    line pins, drop stale approvals (recorded in
 *                                                    removedApprovals). Never adds an approval, never
 *                                                    raises a pin, never touches the anchor.
 *   node scripts/core-plugin-boundary.mjs --anchor   create tests/fixtures/core-plugin-anchor.json ONCE;
 *                                                    refuses when it exists (a new anchor is a contract
 *                                                    exception and needs Thomas's word)
 *   --root <dir>                                     run against another checkout (tests use a temp repo)
 *
 * Logic: scripts/lib/core-plugin-boundary.mjs. Guard: tests/core-plugin-boundary.node.test.ts.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ALLOWLIST_PATH, ANCHOR_PATH, ANCHOR_SHA256, ROOT, allowlistAtMergeBase, anchorSha256, buildAnchor, emptyAllowlist, guard, measureTree,
  readJson, writeAllowlist,
} from './lib/core-plugin-boundary.mjs';

/**
 * Closed grandfathered-plan list (plan-2617 Anhang A): snapshot of 2026-12-03 14:15, all lane:web plans
 * with status checked or in_progress, without 2598 and 2617. Taken over verbatim, never regenerated.
 * Numbers only (public repository).
 */
const GRANDFATHERED_PLANS = Object.freeze([
  390, 406, 439, 464, 470, 522, 525, 544, 559, 560, 582, 587, 600, 601, 607, 621, 625, 626, 628, 630, 636,
  637, 641, 643, 646, 649, 650, 651, 652, 654, 655, 659, 661, 662, 664, 671, 679, 681, 682, 684, 688, 708,
  739, 742, 759, 764, 767, 780, 781, 782, 783, 784, 2000, 2001, 2002, 2003, 2005, 2007, 2013, 2014, 2016,
  2017, 2020, 2022, 2024, 2026, 2027, 2028, 2042, 2050, 2052, 2054, 2057, 2063, 2100, 2102, 2200, 2201, 2202,
  2206, 2207, 2215, 2217, 2218, 2219, 2220, 2222, 2224, 2226, 2227, 2228, 2229, 2235, 2239, 2241, 2246, 2248,
  2250, 2252, 2253, 2254, 2259, 2261, 2262, 2265, 2269, 2271, 2280, 2281, 2283, 2284, 2285, 2290, 2291, 2297,
  2307, 2310, 2311, 2314, 2315, 2316, 2318, 2319, 2320, 2324, 2330, 2331, 2332, 2335, 2336, 2338, 2339, 2340,
  2341, 2343, 2344, 2345, 2346, 2347, 2349, 2351, 2352, 2354, 2355, 2359, 2360, 2361, 2362, 2363, 2364, 2365,
  2367, 2369, 2370, 2372, 2375, 2376, 2381, 2382, 2383, 2384, 2391, 2392, 2394, 2395, 2398, 2399, 2400, 2401,
  2402, 2404, 2405, 2406, 2407, 2408, 2409, 2413, 2417, 2418, 2423, 2424, 2429, 2432, 2433, 2435, 2437, 2438,
  2443, 2444, 2446, 2453, 2455, 2456, 2458, 2459, 2460, 2462, 2463, 2464, 2466, 2468, 2469, 2470, 2471, 2472,
  2474, 2475, 2477, 2480, 2486, 2487, 2488, 2489, 2490, 2492, 2493, 2495, 2497, 2504, 2505, 2515, 2522, 2531,
  2533, 2534, 2538, 2539, 2542, 2543, 2546, 2551, 2554, 2555, 2558, 2559, 2561, 2564, 2565, 2570, 2572, 2574,
  2580, 2581, 2585, 2586, 2588, 2590, 2591, 2592, 2595, 2596, 2597, 2599, 2603, 2606, 2608, 2610, 2611, 2612,
]);

const args = process.argv.slice(2);
const mode = args.find(a => a.startsWith('--') && a !== '--root');
const rootAt = args.indexOf('--root');
const root = rootAt >= 0 && args[rootAt + 1] ? resolve(args[rootAt + 1]) : ROOT;
const anchorFile = resolve(root, ANCHOR_PATH);
const allowlistFile = resolve(root, ALLOWLIST_PATH);
const json = value => `${JSON.stringify(value, null, 2)}
`;

if (mode === '--anchor') {
  if (existsSync(anchorFile)) {
    console.error(`[core-plugin-boundary] refused: ${ANCHOR_PATH} exists and is immutable. A new anchor is a contract exception (contract-plugins Rule 10) and needs Thomas's word.`);
    process.exit(2);
  }
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const anchor = buildAnchor(measureTree({ root }), { commit, date: new Date().toISOString().slice(0, 10), grandfatheredPlans: GRANDFATHERED_PLANS });
  writeFileSync(anchorFile, json(anchor));
  if (!existsSync(allowlistFile)) writeFileSync(allowlistFile, json(emptyAllowlist()));
  console.log(`[core-plugin-boundary] anchor written at ${commit}; canonical sha256 ${anchorSha256(json(anchor))}`);
  console.log('Pin this sha256 as ANCHOR_SHA256 in scripts/lib/core-plugin-boundary.mjs and tests/core-plugin-boundary.node.test.ts.');
} else if (mode === '--write') {
  const anchor = readJson(ANCHOR_PATH, root);
  const allowlist = existsSync(allowlistFile) ? readJson(ALLOWLIST_PATH, root) : emptyAllowlist();
  const base = allowlistAtMergeBase(root);
  if (base.status !== 'ok' && base.status !== 'absent') console.warn(`[core-plugin-boundary] warning: merge base not readable (${base.error}); approvals dropped by hand are not recorded`);
  writeFileSync(allowlistFile, json(writeAllowlist(anchor, allowlist, measureTree({ root }), base.status === 'ok' ? base.json : null)));
  console.log(`[core-plugin-boundary] ${ALLOWLIST_PATH} shrunk to the current tree.`);
} else if (mode === '--check') {
  const violations = guard({ root, onNote: note => console.log(`[core-plugin-boundary] note: ${note}`) });
  for (const v of violations) console.log(`[${v.group}] ${v.message}`);
  const sha = existsSync(anchorFile) ? anchorSha256(readFileSync(anchorFile, 'utf8')) : 'missing';
  console.log(`[core-plugin-boundary] ${violations.length} violation(s); anchor sha256 ${sha} (pinned ${ANCHOR_SHA256})`);
  process.exit(violations.length ? 1 : 0);
} else {
  console.error('usage: node scripts/core-plugin-boundary.mjs --check | --write | --anchor [--root <dir>]');
  process.exit(2);
}
