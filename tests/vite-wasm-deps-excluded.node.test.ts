// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Emscripten / wasm-bindgen packages resolve their `.wasm` relative to their own
 * module URL. The dev optimizer must never pre-bundle them: bundled into
 * node_modules/.vite/deps they ask for `.vite/deps/<name>.wasm`, the dev server
 * answers with the SPA index.html and the WASM compile aborts ("expected magic
 * word 00 61 73 6d"). Seen for @mujoco/mujoco on 2026-11-08 (nighttest: every
 * MuJoCo detail region failed on the dev server).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const config = readFileSync(resolve(__dirname, '../vite.config.ts'), 'utf8');
const excludeLine = config.split('\n').find((l) => /^\s*exclude:\s*\[/.test(l) && l.includes('rapier3d-compat')) ?? '';

describe('optimizeDeps.exclude keeps self-locating WASM packages un-bundled', () => {
  it.each(['@dimforge/rapier3d-compat', 'box2d3-wasm', '@mujoco/mujoco'])('%s is excluded', (pkg) => {
    expect(excludeLine).toContain(`'${pkg}'`);
  });
});
