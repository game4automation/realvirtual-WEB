// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import { glbWithSceneExtras, seedBlob } from './helpers/glb-scene-extras';
import { getProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { ensureDocumentInfoCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-document-info-tools';
import { EXTRAS_SCAN_GENERATION, reconcileSceneExtrasCache, sceneExtrasOfGlbBlob } from '../src/core/project/rv-project-documents';
import { keepDroppedDocumentInfo, protectedSummaryLength } from '../src/core/project/rv-document-info-kept';
import { reportSummaryLengthProblems } from '../src/core/project/rv-document-info-kept-problems';
import { incidentBlockInfo, incidentRowInfo } from './helpers/manifest-open-incident';
import { revisionOfBytes } from '../src/core/project/rv-scene-record';
import { foldProjectScanCache } from '../src/core/project/rv-project-document-cache';
import { clearAllScenes, setDraftScope } from '../src/core/hmi/scene/rv-scene-storage';
import { clearAllSceneOwners } from '../src/core/project/rv-scene-owner';
import { clearAllBlobs } from '../src/core/storage/rv-opfs-blobs';
import type { DocumentInfo } from '../src/core/project/rv-document-info';
import type { RvDocumentEntry, RvProject } from '../src/core/project/rv-project-types';
import type { RVViewer } from '../src/core/rv-viewer';

const MTIME = Date.UTC(2026, 10, 20);
const viewer = { modes: { activeMode: 'hmi' } } as unknown as RVViewer;
const code = 'document-description-kept';
const problems = () => getProblems().filter(p => p.code === code);

async function manifest(root: FakeDir): Promise<RvProject> {
  return JSON.parse((await root.readText('project.json'))!);
}

async function fileInfo(root: FakeDir) {
  return (await sceneExtrasOfGlbBlob(await (await root.getFileHandle('part.glb')).getFile()))?.documentInfo;
}

async function fixture(info?: DocumentInfo): Promise<FakeDir> {
  const root = new FakeDir('description-kept');
  const previous = glbWithSceneExtras(info ? { DocumentInfo: info } : {}, 128, MTIME);
  const current = info ? glbWithSceneExtras({}, 256, MTIME + 10_000) : previous;
  await seedBlob(root, 'part.glb', current);
  const row: RvDocumentEntry = {
    id: 'doc_part', path: 'part.glb', name: 'Fixture part', extrasScan: 2,
    sizeBytes: previous.size, mtimeMs: MTIME,
    sha256: await revisionOfBytes(await previous.arrayBuffer()), futureRow: { preserved: true },
    ...(info ? { documentInfo: info } : {}),
  };
  root.seedText('project.json', JSON.stringify({
    schemaVersion: 2, id: 'prj_kept', name: 'Kept fixture', kind: 'internal',
    documents: [row], future: { preserved: true },
    'rv-project/library-project-migration': { at: '2026-11-20', added: false, hadLibraries: false, replaced: [] },
    'rv-project/script-ref-migration': { at: '2026-11-20', assigned: 0, assignedIds: [], caseMismatches: [] },
    'rv-project/connect-ref-migration': { at: '2026-11-20', assigned: 0, assignedIds: [], unmatched: [] },
  }));
  return root;
}

async function open(root: FakeDir) {
  expect(await getProjectStore().openProjectFolder(asDirHandle(root), { skipPermissionRequest: true })).toBe(true);
}

function row() { return getProjectStore().getSnapshot().documents.find(d => d.id === 'doc_part')!; }

async function runAction(action = problems()[0]!.action!) {
  return commandRegistry.execute(action.commandId, action.args, { origin: 'ui', viewer });
}

beforeEach(async () => {
  localStorage.clear();
  clearAllScenes();
  clearAllSceneOwners();
  setDraftScope(null);
  resetProjectStore();
  clearAllProblems();
  await clearAllBlobs();
  ensureDocumentInfoCommandsRegistered();
});

afterEach(async () => {
  await getProjectStore().closeProject();
  vi.restoreAllMocks();
  clearAllProblems();
  localStorage.clear();
});

describe('plan-2533 A4/A5: a description is never dropped silently', () => {
  it.each(['missing', 'different'] as const)('cacheless %s block: failed commit has no notice; retry persists exactly one history entry', async mode => {
    const root = await fixture(incidentRowInfo);
    if (mode === 'different') await seedBlob(root, 'part.glb', glbWithSceneExtras({ DocumentInfo: incidentBlockInfo }, 256, MTIME));
    const base = await manifest(root);
    const originalRow = base.documents![0]!;
    delete originalRow.sizeBytes; delete originalRow.mtimeMs; delete originalRow.sha256; delete originalRow.extrasScan;
    root.seedText('project.json', JSON.stringify(base));
    const original = await root.readText('project.json');
    await open(root);
    expect(problems()).toEqual([]);
    expect(row().documentInfoKept).toHaveLength(1);
    expect(await root.readText('project.json')).toBe(original);
    await getProjectStore().closeProject(); await open(root);
    expect(problems()).toEqual([]);
    expect(row().documentInfoKept).toHaveLength(1);
    root.failures.fail({ point: 'write', name: 'project.json', times: 1, error: new Error('fixture manifest refused') });
    await expect(getProjectStore().applyManifestDelta(current => ({ ...current, name: 'Real save' }))).rejects.toThrow('fixture manifest refused');
    expect(problems()).toEqual([]);
    expect(await root.readText('project.json')).toBe(original);
    expect(row().documentInfoKept).toHaveLength(1);
    await getProjectStore().applyManifestDelta(current => ({ ...current, name: 'Real save' }));
    expect(problems()).toHaveLength(1);
    expect((await manifest(root)).documents![0]!.documentInfoKept).toEqual([
      expect.objectContaining({ summary: incidentRowInfo.summary, description: incidentRowInfo.description,
        reason: mode === 'missing' ? 'missing-in-file' : 'different-in-file' }),
    ]);
    const kept = (await manifest(root)).documents![0]!.documentInfoKept;
    await getProjectStore().closeProject(); await open(root);
    expect(problems()).toHaveLength(1);
    expect((await manifest(root)).documents![0]!.documentInfoKept).toEqual(kept);
  });

  it.each([false, true])('keeps the entire original text against a cached current-generation prefix; whitespace=%s', async whitespace => {
    const info = { ...incidentRowInfo, summary: whitespace ? ` \r\n ${incidentRowInfo.summary!.slice(0, 9)} \r\n ${incidentRowInfo.summary!.slice(10)} ` : incidentRowInfo.summary };
    const previous: RvDocumentEntry = { id: 'prefix', name: 'Long fixture', path: 'long.glb', sizeBytes: 10, mtimeMs: 1000,
      sha256: 'a'.repeat(64), extrasScan: EXTRAS_SCAN_GENERATION, documentInfo: info, futureRow: 'retained' };
    // The already populated cache is supplied directly: no generation change or file reread.
    const cached = { ...previous, documentInfo: incidentBlockInfo };
    const project: RvProject = { schemaVersion: 2, id: 'p', name: 'P', documents: [previous] };
    const folded = foldProjectScanCache(project, [cached]);
    const next = folded.documents![0]!;
    expect(next.documentInfo).toEqual(info);
    expect(next.futureRow).toBe('retained');
    expect(protectedSummaryLength(next)).toBe(209);
    reportSummaryLengthProblems('p', 'source', [next], new Set());
    expect(getProblems().find(problem => problem.code === 'document-summary-too-long')).toMatchObject({ severity: 'info', detail: expect.stringContaining('209') });
    const scan = await reconcileSceneExtrasCache([{ ...previous, extrasScan: undefined }], {
      stats: [{ path: previous.path, size: 10, mtime: 1000 }],
      readExtras: async () => ({ classification: null, documentInfo: incidentBlockInfo }),
    });
    expect(scan.documents[0]!.documentInfo).toEqual(info);
    expect(protectedSummaryLength(scan.documents[0]!)).toBe(209);
  });

  it.each(['same length', 'other text', 'stamps only'] as const)('uses general exact-text rescue for %s without a prefix diagnostic', mode => {
    const prev: RvDocumentEntry = { id: 'd', path: 'd.glb', name: 'D', documentInfo: { v: 1, summary: 'Original', description: 'Full description', updatedAt: 'new' } };
    const next = { ...prev, documentInfo: { ...prev.documentInfo!, summary: mode === 'stamps only' ? 'Original' : mode === 'same length' ? 'Changed!' : 'Other', updatedAt: 'old' } };
    keepDroppedDocumentInfo(prev, next);
    expect(next.documentInfoKept?.length ?? 0).toBe(mode === 'stamps only' ? 0 : 1);
    expect(protectedSummaryLength(next)).toBeUndefined();
    if (mode !== 'stamps only') expect(next.documentInfoKept![0]!.reason).toBe('different-in-file');
    const again = { ...next };
    keepDroppedDocumentInfo(prev, again);
    expect(again.documentInfoKept).toEqual(next.documentInfoKept);
  });

  it('carries row-owned history even when different stats prevent folding the byte cache', async () => {
    const root = await fixture({ v: 1, summary: 'Prior text' });
    const project = await manifest(root);
    const prior = project.documents![0]!;
    const scanned: RvDocumentEntry = {
      ...prior, sha256: 'changed', sizeBytes: prior.sizeBytes! + 4,
      documentInfoKept: [{ summary: 'Prior text', keptAt: '2026-11-28T00:00:00.000Z', reason: 'missing-in-file' }],
    };
    delete scanned.documentInfo;
    const folded = foldProjectScanCache(project, [scanned]);
    expect(folded.documents![0]!.documentInfoKept).toEqual(scanned.documentInfoKept);
    expect(folded.documents![0]!.futureRow).toEqual({ preserved: true });
    expect(project.documents![0]).not.toHaveProperty('documentInfoKept');
  });

  it.each<DocumentInfo>([
    { v: 1, summary: 'Summary only' },
    { v: 1, description: '# Description only\n\nText' },
    { v: 1, summary: 'Both', description: 'Both fields survive' },
  ])('rescues and restores $summary / $description through the registry', async info => {
    const root = await fixture(info);
    await open(root);
    expect(row()).not.toHaveProperty('documentInfo');
    expect(row().documentInfoKept).toEqual([expect.objectContaining({
      ...(info.summary ? { summary: info.summary } : {}),
      ...(info.description ? { description: info.description } : {}),
      reason: 'missing-in-file', keptAt: expect.any(String),
    })]);
    expect((await manifest(root)).documents![0]!.documentInfoKept).toEqual(row().documentInfoKept);
    expect((await manifest(root)).documents![0]).not.toHaveProperty('documentInfo');
    expect(problems()).toHaveLength(1);
    expect(problems()[0]).toMatchObject({ severity: 'info', action: { label: 'Write into file', commandId: 'document.infoSet' } });
    expect(problems()[0]!.detail).toContain('Fixture part');
    expect(problems()[0]!.detail).toContain('1 kept');
    expect(problems()[0]!.detail).toContain(info.summary ?? info.description!);
    expect(await runAction()).toMatchObject({ ok: true });
    expect(await fileInfo(root)).toMatchObject(info);
    expect(row()).not.toHaveProperty('documentInfoKept');
    expect((await manifest(root)).documents![0]).not.toHaveProperty('documentInfoKept');
    expect(problems()).toEqual([]);
    const saved = await manifest(root);
    expect(saved.future).toEqual({ preserved: true });
    expect(saved.documents![0]!.futureRow).toEqual({ preserved: true });
    await getProjectStore().closeProject();
    await open(root);
    expect(row().documentInfo).toMatchObject(info);
    expect(row()).not.toHaveProperty('documentInfoKept');
    expect(problems()).toEqual([]);
    expect((await manifest(root)).future).toEqual({ preserved: true });
    expect((await manifest(root)).documents![0]!.futureRow).toEqual({ preserved: true });
  });

  it('A5: a file and row without text remain normal and unchanged', async () => {
    const root = await fixture();
    const before = await root.readText('project.json');
    const writes = vi.spyOn(root.failures, 'check');
    await open(root);
    expect(row()).not.toHaveProperty('documentInfoKept');
    expect(problems()).toEqual([]);
    expect(await root.readText('project.json')).toBe(before);
    expect(writes.mock.calls.filter(([point]) => point === 'write')).toEqual([]);
  });

  it('keeps A then B, newest first, deduplicates identical texts and caps at five', async () => {
    const root = await fixture({ v: 1, summary: 'A' });
    await open(root);
    let generation = 0;
    async function lose(text: string) {
      // A normal file edit does not consume an unrelated kept entry.
      await getProjectStore().setDocumentInfo('doc_part', { v: 1, summary: text });
      await getProjectStore().closeProject();
      generation++;
      await seedBlob(root, 'part.glb', glbWithSceneExtras({}, 256 + generation * 4, MTIME + generation * 20_000));
      await open(root);
    }
    await lose('B');
    expect(row().documentInfoKept?.map(k => k.summary)).toEqual(['B', 'A']);
    await lose('B');
    expect(row().documentInfoKept?.map(k => k.summary)).toEqual(['B', 'A']);
    for (const text of ['C', 'D', 'E', 'F']) await lose(text);
    expect(row().documentInfoKept?.map(k => k.summary)).toEqual(['F', 'E', 'D', 'C', 'B']);
    expect(problems()).toHaveLength(1);
    expect(problems()[0]!.detail).toContain('5 kept');
    expect(await runAction()).toMatchObject({ ok: true });
    expect(row().documentInfoKept?.map(k => k.summary)).toEqual(['E', 'D', 'C', 'B']);
    expect((await manifest(root)).documents![0]!.documentInfoKept).toEqual(row().documentInfoKept);
    await getProjectStore().closeProject();
    await open(root);
    expect(row().documentInfoKept?.map(k => k.summary)).toEqual(['E', 'D', 'C', 'B']);
    expect(problems()).toHaveLength(1);
  });

  it('refuses a stale action after switching to a different source with the same ids', async () => {
    const first = await fixture({ v: 1, description: 'Saved in the first source' });
    await open(first);
    const action = problems()[0]!.action!;
    const oldId = problems()[0]!.id;
    await getProjectStore().closeProject();
    expect(problems()).toEqual([]);
    const second = await fixture({ v: 1, description: 'Saved in the second source' });
    await open(second);
    expect(problems()[0]!.id).not.toBe(oldId);
    const before = await second.readText('project.json');
    const writes = vi.spyOn(getProjectStore(), 'setDocumentInfo');
    const bytes = vi.spyOn(getProjectStore().getBackend()!, 'writeDocument');
    const result = await runAction(action);
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toMatch(/expected project, source or document/);
    expect(writes).not.toHaveBeenCalled();
    expect(bytes).not.toHaveBeenCalled();
    expect(await second.readText('project.json')).toBe(before);
    expect(await fileInfo(second)).toBeNull();
    expect(row().documentInfoKept![0]!.description).toBe('Saved in the second source');
  });

  it('a refused byte write leaves the kept text, manifest and problem intact after reload', async () => {
    const root = await fixture({ v: 1, summary: 'Keep on failure', description: 'Still here' });
    await open(root);
    const before = await root.readText('project.json');
    const kept = row().documentInfoKept;
    const problem = problems()[0];
    root.failures.fail({ point: 'write', name: 'part.glb', times: 1, error: new Error('fixture disk full') });
    expect(await runAction()).toMatchObject({ ok: false });
    expect(row().documentInfoKept).toEqual(kept);
    expect(row()).not.toHaveProperty('documentInfo');
    expect(problems()).toEqual([problem]);
    expect(await fileInfo(root)).toBeNull();
    expect(await root.readText('project.json')).toBe(before);
    await getProjectStore().closeProject();
    await open(root);
    expect(row().documentInfoKept).toEqual(kept);
    expect(problems()).toHaveLength(1);
    expect(problems()[0]!.action).toEqual(problem!.action);
    expect(await root.readText('project.json')).toBe(before);
    expect((await manifest(root)).future).toEqual({ preserved: true });
    expect((await manifest(root)).documents![0]!.futureRow).toEqual({ preserved: true });
  });
});
