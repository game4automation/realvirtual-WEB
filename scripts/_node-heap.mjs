// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * _node-heap.mjs — the Node heap ceiling for type-checking child processes.
 *
 * The whole-tree `tsc` needs more than Node's default old-space heap; with the default it
 * dies with "JavaScript heap out of memory". `npm run typecheck` already passes
 * `--max-old-space-size=<MB>` in `package.json`. That script is the ONE place the value is
 * defined: scripts that start their own tsc (e.g. `precheck-community.mjs`) read it from there
 * via `typecheckHeapMb()` instead of hard-coding a second copy that could drift.
 *
 * The value is handed to children through NODE_OPTIONS (`withHeapNodeOptions()`), which also
 * reaches the node processes `npx`/`npm run` spawn. A caller's own NODE_OPTIONS is kept and
 * only extended; if it already sets `--max-old-space-size`, the caller's value wins.
 */

import { readFileSync } from 'node:fs';

// The value in the package.json script: `--max-old-space-size=8192` (Node also accepts `_`).
const HEAP_VALUE = /(?:^|\s)--max[-_]old[-_]space[-_]size[= ]"?(\d+)/;
// One NODE_OPTIONS token that sets the heap: `--max-old-space-size=N`, `--max_old_space_size="N"`
// or the bare flag followed by its value. Matched per token, so `--title=x--max-old-space-size=1`
// is not mistaken for a heap setting.
const HEAP_TOKEN = /^--max[-_]old[-_]space[-_]size(?:=|$)/;

/**
 * Heap size in MB from the `typecheck` script of a package.json object.
 * Throws when the script or the flag is missing — silently falling back to the default heap
 * is exactly the failure this helper exists to prevent.
 * @param {{ scripts?: Record<string, string> }} pkg
 * @returns {number}
 */
export function heapMbFromPackageJson(pkg) {
  const script = pkg?.scripts?.typecheck;
  if (typeof script !== 'string') {
    throw new Error('package.json has no "typecheck" script to read the heap size from');
  }
  const m = HEAP_VALUE.exec(script);
  if (!m) {
    throw new Error(`"typecheck" script has no --max-old-space-size flag: ${script}`);
  }
  return Number(m[1]);
}

/**
 * Heap size in MB of `npm run typecheck`, read from the package.json at `packageJsonUrl`.
 * @param {URL | string} packageJsonUrl
 * @returns {number}
 */
export function typecheckHeapMb(packageJsonUrl) {
  return heapMbFromPackageJson(JSON.parse(readFileSync(packageJsonUrl, 'utf8')));
}

/**
 * Splits NODE_OPTIONS the way Node does (src/node_options.cc): only a literal space separates
 * options (a tab does not), double quotes group and are removed, a backslash inside quotes
 * escapes the next character, empty results are dropped.
 * @param {string} value
 * @returns {string[]}
 */
export function nodeOptionsTokens(value) {
  const tokens = [];
  let token = '';
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (quoted && ch === '\\' && i + 1 < value.length) {
      token += value[++i];
    } else if (ch === '"') {
      quoted = !quoted;
    } else if (!quoted && ch === ' ') {
      if (token) tokens.push(token);
      token = '';
    } else {
      token += ch;
    }
  }
  if (token) tokens.push(token);
  return tokens;
}

/**
 * NODE_OPTIONS value that carries `--max-old-space-size=<heapMb>` on top of `existing`.
 * An existing heap flag is left untouched (the caller's choice wins); other options are kept.
 * @param {string | undefined} existing
 * @param {number} heapMb
 * @returns {string}
 */
export function withHeapNodeOptions(existing, heapMb) {
  const current = (existing ?? '').trim();
  if (nodeOptionsTokens(current).some((token) => HEAP_TOKEN.test(token))) return current;
  const flag = `--max-old-space-size=${heapMb}`;
  return current ? `${current} ${flag}` : flag;
}
