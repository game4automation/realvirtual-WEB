// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2651: the WASM build scripts outside this repository run a copy of
// scripts/write-wasm-deps.mjs whose header states the sha256 pinned here. A change to the script
// without moving the pin goes red, so the copy cannot silently drift from the original.

import { expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

it('write-wasm-deps.mjs matches its pinned sha256 (LF line endings)', () => {
  const text = readFileSync(resolve(ROOT, 'scripts/write-wasm-deps.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const actual = createHash('sha256').update(text, 'utf8').digest('hex');
  const pin = JSON.parse(readFileSync(resolve(ROOT, 'scripts/write-wasm-deps.pin.json'), 'utf8')) as { sha256: string };
  expect(actual, 'scripts/write-wasm-deps.mjs changed: update the copy used by the out-of-repo WASM build '
    + 'scripts (its header names this hash), then set scripts/write-wasm-deps.pin.json to ' + actual).toBe(pin.sha256);
});
