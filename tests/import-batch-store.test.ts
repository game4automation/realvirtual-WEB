import { beforeEach, expect, it, vi } from 'vitest';
import { startImportBatch, abortImportJob, getImportJobSnapshot, _resetImportJobForTests } from '../src/plugins/unified-import/import-job-store';
import type { ImportBatchJob } from '../src/plugins/unified-import/import-job-store';
import type { CadImportProvider, ImportProviderResult } from '../src/core/import/rv-import-provider';
vi.mock('../src/core/import/rv-import-object', () => ({ importObject: vi.fn(async () => ({ warnings: [], placedIds: [], persisted: true })) }));
const result = (): ImportProviderResult => ({ ok: [{ kind: 'glb', bytes: new ArrayBuffer(8), suggestedName: 'part' }], failed: [] });
function job(resolve: CadImportProvider['resolve']): ImportBatchJob {
  return { viewer: {} as ImportBatchJob['viewer'], provider: { id: 'fake', label: 'Fake', availability: () => 'ready', onAvailabilityChange: () => () => {}, renderConfigTab: () => null, resolve }, input: { kind: 'files', files: [] }, opts: { isEditor: false, alignToFloor: true } };
}
beforeEach(_resetImportJobForTests);
it('runs serially, rejects a competing batch and retains every result', async () => {
  let release!: (r: ImportProviderResult) => void;
  const second = vi.fn(async () => result());
  expect(startImportBatch([job(() => new Promise(r => { release = r; })), job(second)])).toBe(true);
  expect(startImportBatch([job(second)])).toBe(false);
  await vi.waitFor(() => expect(release).toBeDefined());
  expect(second).not.toHaveBeenCalled();
  release(result());
  await vi.waitFor(() => expect(getImportJobSnapshot().status).toBe('idle'));
  expect(second).toHaveBeenCalledTimes(1);
  expect(getImportJobSnapshot().batch?.results.map(r => r?.kind)).toEqual(['success', 'success']);
});
it('cancels the running and pending jobs and drops late results', async () => {
  let release!: (r: ImportProviderResult) => void;
  const pending = vi.fn(async () => result());
  startImportBatch([job(() => new Promise(r => { release = r; })), job(pending)]);
  await vi.waitFor(() => expect(release).toBeDefined());
  abortImportJob();
  expect(getImportJobSnapshot().batch?.results.map(r => r?.kind)).toEqual(['cancelled', 'cancelled']);
  release(result());
  await Promise.resolve(); await Promise.resolve();
  expect(pending).not.toHaveBeenCalled();
  expect(getImportJobSnapshot().outcome?.kind).toBe('cancelled');
});
it('continues after a failed job', async () => {
  startImportBatch([job(async () => ({ ok: [], failed: [{ id: 'a', error: 'bad' }] })), job(async () => result())]);
  await vi.waitFor(() => expect(getImportJobSnapshot().status).toBe('idle'));
  expect(getImportJobSnapshot().batch?.results.map(r => r?.kind)).toEqual(['error', 'success']);
  expect(getImportJobSnapshot().outcome?.kind).toBe('error');
});

import { importIntoAsset } from '../src/core/import/rv-import-asset';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
it('checks cancellation at the editor document attachment boundary', async () => {
  const controller = new AbortController();
  const attach = vi.fn();
  const doc = { importCad: async (_result: unknown, options: { beforeAttach: () => void }) => {
    controller.abort();
    options.beforeAttach();
    attach();
    return 'part';
  } } as unknown as AssetDocument;
  await expect(importIntoAsset(doc, [{ kind: 'glb', suggestedName: 'part', bytes: new ArrayBuffer(8),
    cadlink: { File: 'part.step', Sha256: 'a', Quality: 'standard', ImportScaleFactor: 1, ZIsUpVector: false },
  }], { signal: controller.signal })).rejects.toThrow();
  expect(attach).not.toHaveBeenCalled();
});

// Defaults belong to the last completed import, including a successful placement with warnings.
it.each(['success', 'failure', 'cancel'] as const)('persists options only after successful completion: %s', async mode => {
  const key = 'rv.import.options.solidworks';
  localStorage.setItem(key, '{"quality":"old"}');
  let release!: (r: ImportProviderResult) => void;
  const pending = job(() => new Promise(r => { release = r; }));
  pending.formatId = 'solidworks'; pending.optionsToPersist = '{"quality":"fine"}';
  startImportBatch([pending]);
  await vi.waitFor(() => expect(release).toBeDefined());
  expect(localStorage.getItem(key)).toBe('{"quality":"old"}');
  if (mode === 'cancel') abortImportJob();
  release(mode === 'failure' ? { ok: [], failed: [{ id: 'part', error: 'bad' }] } : result());
  await vi.waitFor(() => expect(getImportJobSnapshot().status).toBe('idle'));
  await Promise.resolve();
  expect(localStorage.getItem(key)).toBe(mode === 'success' ? '{"quality":"fine"}' : '{"quality":"old"}');
  localStorage.removeItem(key);
});
