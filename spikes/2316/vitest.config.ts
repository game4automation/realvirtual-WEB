// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Invoke only via: node scripts/with-test-lock.mjs vitest run -c spikes/2316/vitest.config.ts
// Deliberately outside tests/: MuJoCo is an out-of-band, on-demand dependency.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const ROOT = resolve(__dirname, '../..');
const PRIVATE_DIR = resolve(ROOT, '../realvirtual-WebViewer-Private~/src');
const HAS_PRIVATE = existsSync(PRIVATE_DIR);

export default defineConfig({
  define: {
    __RV_HAS_PRIVATE__: JSON.stringify(HAS_PRIVATE),
    __RV_EMBED__: 'false',
    __RV_INTERNAL__: 'true',
  },
  resolve: {
    alias: {
      '@rv': resolve(ROOT, 'src'),
      '@rv-private': HAS_PRIVATE ? PRIVATE_DIR : resolve(ROOT, 'src/private-stubs'),
    },
  },
  test: {
    name: 'spike-2316',
    environment: 'node',
    root: ROOT,
    include: ['spikes/2316/*.test.ts'],
    pool: 'forks',
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 900_000,
    hookTimeout: 300_000,
    globalSetup: [
      resolve(ROOT, 'spikes/659/ensure-deps.mjs'),
      resolve(ROOT, 'tests/global-lock-guard.ts'),
    ],
  },
});
