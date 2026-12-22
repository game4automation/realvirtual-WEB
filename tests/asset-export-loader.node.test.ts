// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { importChunk, canRetryChunk, type ChunkImportState } from '../src/core/rv-chunk-import';

const exporterPath = '../src/core/editor/rv-asset-glb-export';
afterEach(() => {
  vi.doUnmock(exporterPath);
  vi.resetModules();
});

describe('asset exporter chunk loader', () => {
  it('uses the shared recovery to import a fresh URL without replacing the failed factory', async () => {
    const state: ChunkImportState = { failedUrl: null, retries: 0, importFailures: 0 };
    // The trailing JS comment absorbs the retry query in a native data-URL import.
    // The browser network case lives in e2e/asset-export-recovery.spec.ts.
    const url = `data:text/javascript,${encodeURIComponent('export const recovered = true; //')}`;
    const load = vi.fn(async () => { throw new TypeError(`Failed to fetch dynamically imported module: ${url}`); });
    await expect(importChunk(state, load)).rejects.toThrow('Failed to fetch');
    expect(await importChunk<{ recovered: boolean }>(state, load)).toMatchObject({ recovered: true });
    expect(load).toHaveBeenCalledTimes(1);
    expect(state.retries).toBe(1);
    expect(canRetryChunk(state)).toBe(true);
  });

  it('does no work at import and shares pending warm-up and saves', async () => {
    let release!: () => void;
    const delivery = new Promise<void>(resolve => { release = resolve; });
    const factory = vi.fn(async () => {
      await delivery;
      return { exportAssetGlb: vi.fn() };
    });
    vi.doMock(exporterPath, factory);
    const loader = await import('../src/core/editor/rv-asset-glb-export-loader');
    expect(factory).not.toHaveBeenCalled();
    loader.warmAssetGlbExporter();
    const firstSave = loader.loadAssetGlbExporter();
    const secondSave = loader.loadAssetGlbExporter();
    expect(firstSave).toBe(secondSave);
    release();
    const exporter = await firstSave;
    expect(await secondSave).toBe(exporter);
    expect(await loader.loadAssetGlbExporter()).toBe(exporter);
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('does not retain a failed request and retries after the chunk becomes available', async () => {
    vi.doMock(exporterPath, () => { throw new Error('Chunk unavailable'); });
    const loader = await import('../src/core/editor/rv-asset-glb-export-loader');
    loader.warmAssetGlbExporter();
    // vitest wraps an error thrown by a mock factory; the original one is its cause.
    const failure = await loader.loadAssetGlbExporter().then(() => null, (error: unknown) => error as Error);
    expect(failure).toBeInstanceOf(Error);
    expect(`${failure!.message} ${(failure!.cause as Error | undefined)?.message ?? ''}`).toContain('Chunk unavailable');
    const exportAssetGlb = vi.fn();
    // Replace unavailable delivery without reloading the production loader:
    // retaining its rejected promise would still fail this second request.
    vi.doMock(exporterPath, () => ({ exportAssetGlb }));
    expect((await loader.loadAssetGlbExporter()).exportAssetGlb).toBe(exportAssetGlb);
  });
});
