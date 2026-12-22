// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * import-job-store tests — the one background import job behind the Unified
 * Import Dialog and the floating progress tile.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  startImportJob, abortImportJob, dismissImportOutcome,
  getImportJobSnapshot, _resetImportJobForTests,
} from '../src/plugins/unified-import/import-job-store';
import type { CadImportProvider, ImportProviderResult } from '../src/core/import/rv-import-provider';
import type { RVViewer } from '../src/core/rv-viewer';
import { importObject } from '../src/core/import/rv-import-object';

vi.mock('../src/core/import/rv-import-object', () => ({ importObject: vi.fn() }));

const imported: unknown[][] = [];

function makeViewer(): RVViewer {
  return {
    getPlugin: (id: string) => id === 'asset-editor'
      ? { importItems: async (items: unknown[]) => { imported.push(items); return items.map((_, i) => `node-${i}`); } }
      : undefined,
  } as unknown as RVViewer;
}

function makeProvider(resolve: CadImportProvider['resolve']): CadImportProvider {
  return {
    id: 'fake', label: 'Fake', order: 1,
    availability: () => 'ready',
    onAvailabilityChange: () => () => undefined,
    renderConfigTab: () => null,
    resolve,
  };
}

const glbItem = (name: string): ImportProviderResult => ({
  ok: [{ kind: 'glb', bytes: new ArrayBuffer(8), suggestedName: name }],
  failed: [],
});

beforeEach(() => {
  _resetImportJobForTests();
  imported.length = 0;
  vi.mocked(importObject).mockReset();
  vi.mocked(importObject).mockResolvedValue({ placedIds: ['placed-1'], persisted: true, warnings: [] });
});

describe('import-job-store', () => {
  it.each([true, false])('keeps provider warnings out of errors and prefixes names once (isEditor=%s)', async (isEditor) => {
    const result = {
      ...glbItem('Part'),
      warnings: [
        { id: 'part.prt', error: 'part.prt: A loop was lost (geometry.loop_lost)' },
        { id: 'part.prt', error: 'Assembly colours may be incomplete.' },
      ],
    };
    const p = makeProvider(async () => result);
    startImportJob(makeViewer(), p, { kind: 'custom', data: null }, { isEditor, alignToFloor: true });

    await vi.waitFor(() => expect(getImportJobSnapshot().outcome).not.toBeNull());
    expect(getImportJobSnapshot().outcome).toEqual({
      kind: 'warning',
      errors: [],
      warnings: ['part.prt: A loop was lost (geometry.loop_lost)', 'part.prt: Assembly colours may be incomplete.'],
      importedNames: ['Part'],
    });
    if (isEditor) {
      expect(imported).toEqual([result.ok]);
      expect(importObject).not.toHaveBeenCalled();
    } else {
      expect(importObject).toHaveBeenCalledWith(expect.anything(), result.ok, expect.objectContaining({ skipAutoAlign: false }));
      expect(imported).toHaveLength(0);
    }
  });

  it('combines provider and scene sink warnings', async () => {
    vi.mocked(importObject).mockResolvedValue({ placedIds: ['placed-1'], persisted: false, warnings: ['Could not persist the imported part.'] });
    const p = makeProvider(async () => ({ ...glbItem('Part'), warnings: [{ id: 'part.prt', error: 'A loop was lost.' }] }));
    startImportJob(makeViewer(), p, { kind: 'custom', data: null }, { isEditor: false, alignToFloor: true });

    await vi.waitFor(() => expect(getImportJobSnapshot().outcome).not.toBeNull());
    expect(getImportJobSnapshot().outcome).toMatchObject({
      kind: 'warning', errors: [], warnings: ['part.prt: A loop was lost.', 'Could not persist the imported part.'],
    });
  });

  it.each([true, false])('keeps real failures as errors and prefixes names once (isEditor=%s)', async (isEditor) => {
    const p = makeProvider(async () => ({
      ...glbItem('Part'),
      failed: [{ id: 'bad.prt', error: 'bad.prt: No geometry.' }, { id: 'other.prt', error: 'Unsupported variant.' }],
      warnings: [{ id: 'part.prt', error: 'part.prt: A loop was lost.' }],
    }));
    startImportJob(makeViewer(), p, { kind: 'custom', data: null }, { isEditor, alignToFloor: true });

    await vi.waitFor(() => expect(getImportJobSnapshot().outcome).not.toBeNull());
    expect(getImportJobSnapshot().outcome).toEqual({
      kind: 'error', errors: ['bad.prt: No geometry.', 'other.prt: Unsupported variant.'],
      warnings: ['part.prt: A loop was lost.'], importedNames: ['Part'],
    });
  });

  it('runs a job to success and reports imported names', async () => {
    const p = makeProvider(async (_i, onProgress) => {
      onProgress?.({ percent: 0.5, label: 'Halfway' });
      return glbItem('Conveyor');
    });
    const started = startImportJob(makeViewer(), p, { kind: 'custom', data: null }, { isEditor: true, alignToFloor: true });
    expect(started).toBe(true);
    expect(getImportJobSnapshot().status).toBe('running');

    await vi.waitFor(() => expect(getImportJobSnapshot().outcome).not.toBeNull());
    const snap = getImportJobSnapshot();
    expect(snap.status).toBe('idle');
    expect(snap.outcome).toMatchObject({ kind: 'success', importedNames: ['Conveyor'] });
    expect(imported).toHaveLength(1);
  });

  it('normalizes a throwing provider into an error outcome (never a crash)', async () => {
    const p = makeProvider(async () => { throw new Error('memory access out of bounds'); });
    startImportJob(makeViewer(), p, { kind: 'custom', data: null }, { isEditor: true, alignToFloor: true });

    await vi.waitFor(() => expect(getImportJobSnapshot().outcome).not.toBeNull());
    const snap = getImportJobSnapshot();
    expect(snap.outcome?.kind).toBe('error');
    expect(snap.outcome?.errors[0]).toMatch(/memory access/);
    expect(imported).toHaveLength(0);
  });

  it('abort yields a cancelled outcome and never runs the sink', async () => {
    const p = makeProvider((_i, _p, signal) => new Promise((_, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')));
    }));
    startImportJob(makeViewer(), p, { kind: 'custom', data: null }, { isEditor: true, alignToFloor: true });
    expect(getImportJobSnapshot().status).toBe('running');

    abortImportJob();
    await vi.waitFor(() => expect(getImportJobSnapshot().outcome).not.toBeNull());
    expect(getImportJobSnapshot().outcome?.kind).toBe('cancelled');
    expect(imported).toHaveLength(0);
  });

  it('refuses a second job while one is running (one at a time)', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const p = makeProvider(async () => { await gate; return glbItem('A'); });

    expect(startImportJob(makeViewer(), p, { kind: 'custom', data: null }, { isEditor: true, alignToFloor: true })).toBe(true);
    expect(startImportJob(makeViewer(), p, { kind: 'custom', data: null }, { isEditor: true, alignToFloor: true })).toBe(false);

    release();
    await vi.waitFor(() => expect(getImportJobSnapshot().outcome).not.toBeNull());
    expect(getImportJobSnapshot().outcome?.kind).toBe('success');
  });

  it('dismissImportOutcome clears the outcome', async () => {
    const p = makeProvider(async () => glbItem('B'));
    startImportJob(makeViewer(), p, { kind: 'custom', data: null }, { isEditor: true, alignToFloor: true });
    await vi.waitFor(() => expect(getImportJobSnapshot().outcome).not.toBeNull());

    dismissImportOutcome();
    expect(getImportJobSnapshot().outcome).toBeNull();
  });
});
