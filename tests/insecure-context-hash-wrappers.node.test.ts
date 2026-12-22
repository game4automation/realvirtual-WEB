// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createHash, webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sha256HexBytes } from '../src/core/engine/rv-parametric-hash';
import { digestOfBytes } from '../src/core/share/rv-share-trust-store';
import { hashBytes } from '../src/core/rv-script-runtime-loader';
import { sha256Hex } from '../src/core/material-flow/rv-project-manager';
import { deriveNodeId } from '../src/core/engine/rv-node-id';

afterEach(() => vi.unstubAllGlobals());

describe('hash wrappers on a page served over plain http', () => {
  it.each(['', 'abc', 'A model revision with UTF-8: \u00e4\u2192'])('preserves SHA-256 values for %j', async text => {
    const bytes = new TextEncoder().encode(text);
    const expected = createHash('sha256').update(bytes).digest('hex');
    const fileHash = createHash('sha256').update('model file').digest('hex');
    const expectedId = createHash('sha256').update(`${fileHash}:17`).digest('hex').slice(0, 16);
    const values = () => Promise.all([
      sha256HexBytes(bytes),
      digestOfBytes(bytes.buffer),
      hashBytes(bytes.buffer),
      sha256Hex(text),
      deriveNodeId(fileHash.toUpperCase(), 17),
    ]);

    vi.stubGlobal('crypto', webcrypto);
    const native = await values();
    expect(native).toEqual([expected, expected, expected.slice(0, 16), expected, expectedId]);

    vi.stubGlobal('crypto', { subtle: undefined });
    expect(await values()).toEqual(native);
  });
});
