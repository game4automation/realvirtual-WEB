// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync } from 'node:fs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { _newOperationId } from '../src/core/hmi/connect-store';
import { newIdempotencyKey } from '../src/core/share/rv-share-upload';
import { newReplaceOperationId } from '../src/core/hmi/scene/scene-document-view';

const uuid = '12345678-1234-4234-8234-123456789abc';
beforeEach(() => {
  vi.stubGlobal('crypto', { randomUUID: vi.fn(() => uuid) });
});
afterEach(() => vi.unstubAllGlobals());

it('preserves native CONNECT operation ids', () => {
  expect(_newOperationId()).toBe(uuid);
});
it('preserves native share idempotency keys', () => {
  expect(newIdempotencyKey()).toBe(uuid);
});
it('preserves native scene replace operation ids', () => {
  expect(newReplaceOperationId()).toBe(`apply-${uuid}`);
});

// Private coverage is optional in a public-only checkout.
const privateRoot = new URL('../../realvirtual-WebViewer-Private~/src/', import.meta.url);
it.skipIf(!existsSync(privateRoot))('preserves native agent idempotency keys', async () => {
  const path = new URL('plugins/agents/remote-agent-provider.ts', privateRoot).href;
  const { createIdempotencyKey } = await import(/* @vite-ignore */ path);
  expect(createIdempotencyKey()).toBe(uuid);
});
it.skipIf(!existsSync(privateRoot))('preserves native USD preview tokens', async () => {
  const path = new URL('plugins/usd/usd-extras-apply.ts', privateRoot).href;
  const { newToken } = await import(/* @vite-ignore */ path);
  expect(newToken('abcdefghijklmnopqrst')).toBe(`usdx-${uuid}-abcdefghijkl`);
  expect(newToken('short')).toBe(`usdx-${uuid}-short`);
});
