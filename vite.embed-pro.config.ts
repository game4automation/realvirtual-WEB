// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { defineConfig } from 'vite';
import { existsSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { resolve } from 'node:path';
// @ts-expect-error ? shared JavaScript build helper.
import { embedProConfig } from './scripts/embed-pro-config.mjs';
import { stageFilteredSourceTree, assertNoCrossTierLeak } from './scripts/_workspace-lib.mjs';

const profile = { tier: 'commercial' as const, restrictedFeatures: [] };
// Stage only inside this checkout; never mutate the private source tree.
const stageRoot = resolve(__dirname, '.cache/rv-embed-pro-filtered-stage');
const cleanup = () => rmSync(stageRoot, { recursive: true, force: true });
cleanup();
const staged = stageFilteredSourceTree({
  audience: 'customer',
  coreRoot: __dirname,
  privateRoot: resolve(__dirname, '../realvirtual-WebViewer-Private~'),
  profile, destinationRoot: stageRoot, workspaceFiles: false,
});
try {
  assertNoCrossTierLeak(staged.workspaceRoot, staged.manifest, profile, 'customer');
  const modules = resolve(staged.coreRoot, 'node_modules');
  if (!existsSync(modules)) symlinkSync(realpathSync(resolve(__dirname, 'node_modules')), modules, process.platform === 'win32' ? 'junction' : 'dir');
} catch (error) { cleanup(); throw error; }
let config;
try {
  config = embedProConfig({ coreRoot: staged.coreRoot, privateRoot: staged.privateRoot, outputRoot: __dirname });
} catch (error) { cleanup(); throw error; }
config.plugins.push({
  name: 'rv-embed-pro-stage-cleanup',
  buildEnd(error?: Error) { if (error) cleanup(); },
  closeBundle: cleanup,
});
export default defineConfig(config);
