// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('node identity has one lookup route', () => {
  it('keeps the removed remap table out of every source file', () => {
    const root = resolve(__dirname, '../src');
    const hits = readdirSync(root, { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => resolve(entry.parentPath, entry.name))
      .filter(file => /nodeIdRemap|addNodeIdRemap/.test(readFileSync(file, 'utf8')));
    expect(hits).toEqual([]);
  });
});
