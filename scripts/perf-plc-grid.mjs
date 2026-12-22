// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * npm run perf:plc-grid
 *
 * plan-2404 Phase 2b (P8) measurement, run in a measurement window (not part of any gating suite): runs the
 * private measurement file `tests/plc-motion-target-grid-perf.node.ts` of the sibling realvirtual-WebViewer-Private~
 * checkout with the node test config. Its file name does not match the suite pattern `*.node.test.ts`, so this
 * script widens `include` to exactly that one file. The file prints one line
 * `[perf:plc-grid] {"publicationMedianMs":..,"scanMedianMsN1":..,"scanMedianMs448":..,"scanExtraMs":..}`
 * and asserts no time budget. Without the private checkout the script reports that and exits 1.
 */
import path from 'node:path';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Relative to ROOT, the same way vitest.node.config.ts includes the private node tests.
const include = '../realvirtual-WebViewer-Private~/tests/plc-motion-target-grid-perf.node.ts';
if (!existsSync(path.resolve(ROOT, include))) {
  console.error(`[perf:plc-grid] private measurement file not found: ${path.resolve(ROOT, include)}`);
  process.exit(1);
}
const { startVitest } = await import('vitest/node');
const vitest = await startVitest('test', [], {
  root: ROOT, config: path.resolve(ROOT, 'vitest.node.config.ts'), include: [include], watch: false,
});
const files = vitest?.state.getFiles() ?? [];
const failed = !files.length || files.some(file => file.result?.state === 'fail');
await vitest?.close();
process.exit(failed ? 1 : 0);
