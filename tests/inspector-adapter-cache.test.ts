// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { loadRuleAdapters } from '../src/core/hmi/rv-inspector-adapters';

const adapters = await Promise.all([
  import('../src/core/engine/rv-ui-meta'), import('../src/core/hmi/rv-field-groups'),
]);

it('clears the real loader promise after an inner import fails, then caches success', async () => {
  const importer = vi.fn<NonNullable<Parameters<typeof loadRuleAdapters>[0]>>()
    .mockRejectedValueOnce(new Error('Inner chunk unavailable'))
    .mockImplementation(async () => adapters);
  const first = loadRuleAdapters(importer);
  expect(loadRuleAdapters(importer)).toBe(first);
  await expect(first).rejects.toThrow('Inner chunk unavailable');
  const retry = loadRuleAdapters(importer);
  expect(retry).not.toBe(first);
  const modules = await retry;
  expect(modules[0].subscribeUiMeta).toBeTypeOf('function');
  expect(modules[1].isVisible).toBeTypeOf('function');
  expect(loadRuleAdapters(importer)).toBe(retry);
  expect(importer).toHaveBeenCalledTimes(2);
});
