// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync } from 'node:fs';
import path from 'node:path';

// Options whose separate next token is a value; unknown options are boolean.
// --logHeapUsage is boolean too. Use --opt=value for other value options.
export const VALUE_OPTIONS = new Set([
  '--config', '-c', '--root', '-r', '--dir', '--project', '--testNamePattern', '-t',
  '--reporter', '--outputFile', '--maxWorkers', '--minWorkers', '--pool', '--shard',
  '--exclude', '--environment', '--mode', '--testTimeout', '--hookTimeout',
  '--teardownTimeout', '--retry', '--bail', '--sequence.seed', '--maxConcurrency',
]);

const SUBCOMMANDS = new Set(['run', 'watch', 'dev', 'bench', 'related', 'list']);
const TRUTHY = new Set(['1', 'true', 'on', 'yes']);
const truthy = (value) => TRUTHY.has(String(value ?? '').trim().toLowerCase());

/** Refuse accidental substring filters and unattended implicit full suites. */
export function checkVitestFileArgs(args, { env = process.env, cwd = process.cwd(), exists = existsSync } = {}) {
  const files = [];
  let positionalOnly = false;
  let firstPositional = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!positionalOnly) {
      if (arg === '--') { positionalOnly = true; continue; }
      if (arg.startsWith('-')) {
        if (!arg.includes('=') && VALUE_OPTIONS.has(arg)) i++;
        continue;
      }
      if (firstPositional && SUBCOMMANDS.has(arg)) {
        firstPositional = false;
        continue;
      }
    }
    firstPositional = false;
    files.push(arg);
  }

  if (!truthy(env.RV_TEST_ALLOW_FILTER)) {
    const invalid = files.filter((arg) => !exists(path.resolve(cwd, arg)));
    if (invalid.length) return {
      ok: false,
      message: `Invalid file arguments: ${invalid.map((arg) => JSON.stringify(arg)).join(', ')}. `
        + 'vitest would treat each as a substring filter and run every file whose path contains it; '
        + 'pass real paths, use --opt=value if it is the value of an option this guard does not know, '
        + 'or set RV_TEST_ALLOW_FILTER=1 for a deliberate filter. '
        + 'Paths are relative to the WEB root; Private tests are named as '
        + '../realvirtual-WebViewer-Private~/tests/<file> and run through npm run test:node / npm test '
        + '(a bare npx vitest bypasses this wrapper and takes the test lock as class heavy).',
    };
  }
  if (!files.length && truthy(env.RV_TEST_UNATTENDED) && !truthy(env.RV_TEST_FULL)) return {
    ok: false,
    message: 'An unattended run without a file would run the WHOLE suite; pass the files, '
      + 'or set RV_TEST_FULL=1 for a deliberate full suite.',
  };
  return { ok: true, files };
}
