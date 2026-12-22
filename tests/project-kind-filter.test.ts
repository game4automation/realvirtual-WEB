// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chipsVisible, countKinds, filterRows, KIND_FILTER_STORAGE_KEY, normalizeKind,
  PROJECT_KIND_OPTIONS, readKindSelection, writeKindSelection,
} from '../src/core/hmi/projects/project-kind-filter';
import { FakeDir, asDirHandle } from './helpers/fake-fs-handles';
import type { ProjectListRow } from '../src/core/hmi/projects/ProjectsList';
import { bundledProjectRows, projectRowsWithConnect } from '../src/core/hmi/projects/bundled-project-rows';
import type { ConnectProjectFolderRow } from '../src/core/project/connect/connect-folder-types';

const handles = new Map<string, FileSystemDirectoryHandle>();
vi.mock('../src/core/engine/rv-local-filesystem', async original => ({
  ...await original<typeof import('../src/core/engine/rv-local-filesystem')>(),
  getHandle: async (key: string) => handles.get(key) ?? null,
  listHandleKeys: async () => [...handles.keys()],
}));
const { readLinkedProjects, recordLinkedProject, probeLinkedProjectState, LS_KEY_LINKED_PROJECTS } =
  await import('../src/core/project/rv-project-linked');

beforeEach(() => {
  handles.clear();
  localStorage.removeItem(KIND_FILTER_STORAGE_KEY);
  localStorage.removeItem(LS_KEY_LINKED_PROJECTS);
});
afterEach(() => { vi.restoreAllMocks(); });

describe('project kind filtering', () => {
  const rows = [...PROJECT_KIND_OPTIONS.map(kind => ({ id: kind, kind })),
    { id: 'missing' }, { id: 'future', kind: 'future' }];

  it('offers only the four selectable kinds and displays examples neutrally', () => {
    expect(PROJECT_KIND_OPTIONS).toEqual(['library', 'customer', 'demo', 'internal']);
    expect(normalizeKind('examples')).toBeNull();
    localStorage.setItem(KIND_FILTER_STORAGE_KEY, '["examples"]');
    expect(readKindSelection()).toEqual([]);
    for (const kind of PROJECT_KIND_OPTIONS) expect(normalizeKind(kind)).toBe(kind);
    for (const raw of [undefined, null, '', 'Library', 'future', 2, {}, []]) expect(normalizeKind(raw)).toBeNull();
  });

  it('filters single/multiple kinds, All, and No kind without changing rows', () => {
    for (const kind of PROJECT_KIND_OPTIONS) expect(filterRows(rows, [kind]).map(r => r.id)).toEqual([kind]);
    expect(filterRows(rows, ['library', 'demo']).map(r => r.id)).toEqual(['library', 'demo']);
    expect(filterRows(rows, [null]).map(r => r.id)).toEqual(['missing', 'future']);
    expect(filterRows(rows, [])).toEqual(rows);
    expect(rows.at(-1)?.kind).toBe('future');
  });

  it('counts all rows; chips appear only when at least two kinds occur', () => {
    expect(countKinds(rows)).toEqual({ library: 1, customer: 1, demo: 1, internal: 1, none: 2 });
    expect(chipsVisible(countKinds(rows))).toBe(true);
    expect(chipsVisible(countKinds([]))).toBe(false);
    expect(chipsVisible(countKinds([{ kind: 'library' }, { kind: 'library' }]))).toBe(false);
    expect(chipsVisible(countKinds([{ kind: 'library' }, {}]))).toBe(true);
  });

  it('preserves an empty-result selection rather than falling back to All', () => {
    writeKindSelection(['internal']);
    expect(filterRows([{ kind: 'demo' }], readKindSelection())).toEqual([]);
    expect(readKindSelection()).toEqual(['internal']);
  });

  it('round-trips selection, ignores corrupt/unknown entries, and tolerates inaccessible storage', () => {
    expect(readKindSelection()).toEqual([]);
    writeKindSelection(['library', null, 'demo']);
    expect(readKindSelection()).toEqual(['library', null, 'demo']);
    for (const raw of ['broken', '{}', 'null']) {
      localStorage.setItem(KIND_FILTER_STORAGE_KEY, raw);
      expect(readKindSelection()).toEqual([]);
    }
    localStorage.setItem(KIND_FILTER_STORAGE_KEY, '["library","future",42,"library",null]');
    expect(readKindSelection()).toEqual(['library', null]);
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
    expect(readKindSelection()).toEqual([]);
    expect(() => writeKindSelection(['demo'])).not.toThrow();
  });
});

describe('linked manifest kind cache', () => {
  it('reads old rows and preserves raw future kinds; undefined keeps, null clears', () => {
    recordLinkedProject({ id: 'p', name: 'Old', opened: false });
    expect(readLinkedProjects()[0]?.kind).toBeUndefined();
    recordLinkedProject({ id: 'p', name: 'Old', kind: 'future', opened: false });
    const initial = readLinkedProjects()[0]!;
    recordLinkedProject({ id: 'p', name: 'Renamed', opened: false });
    expect(readLinkedProjects()[0]).toMatchObject({ kind: 'future', linkedAt: initial.linkedAt });
    expect(JSON.parse(localStorage.getItem(LS_KEY_LINKED_PROJECTS)!)[0].kind).toBe('future');
    recordLinkedProject({ id: 'p', name: 'Renamed', kind: null, opened: false });
    expect(readLinkedProjects()[0]).not.toHaveProperty('kind');
    expect(JSON.parse(localStorage.getItem(LS_KEY_LINKED_PROJECTS)!)[0]).not.toHaveProperty('kind');
    recordLinkedProject({ id: 'p', name: 'Renamed', kind: undefined, opened: false });
    expect(JSON.parse(localStorage.getItem(LS_KEY_LINKED_PROJECTS)!)[0]).not.toHaveProperty('kind');
  });

  it('probes external changes and removed kinds only after queryPermission is granted, never prompting', async () => {
    const dir = new FakeDir('plant');
    const getFile = vi.spyOn(dir, 'getFileHandle');
    const request = vi.spyOn(dir, 'requestPermission');
    handles.set('projectfolder:p', asDirHandle(dir));
    recordLinkedProject({ id: 'p', name: 'Plant', kind: 'customer', opened: false });
    const seed = (kind?: string) => dir.seedText('project.json', JSON.stringify({
      schemaVersion: 2, id: 'p', name: 'Plant', documents: [], ...(kind ? { kind } : {}),
    }));
    seed('library');
    dir.permissions.readwrite = 'prompt';
    expect(await probeLinkedProjectState('p')).toBe('needs-grant');
    expect(getFile).not.toHaveBeenCalled();
    expect(readLinkedProjects()[0]?.kind).toBe('customer');
    dir.permissions.readwrite = 'granted';
    expect(await probeLinkedProjectState('p')).toBe('ready');
    expect(readLinkedProjects()[0]?.kind).toBe('library');
    seed();
    await probeLinkedProjectState('p');
    expect(readLinkedProjects()[0]).not.toHaveProperty('kind');
    expect(request).not.toHaveBeenCalled();
  });
});

describe('bundled and CONNECT kind origins', () => {
  it('carries the bundled manifest kind', () => {
    expect(bundledProjectRows([{ projectId: 'lib', name: 'Library', kind: 'library', isDemo: false }])[0]?.kind).toBe('library');
  });

  it('keeps the cached kind through READY → offline → READY, with listing kind taking precedence', () => {
    const browser: ProjectListRow[] = [{ id: 'p', name: 'Plant', hint: 'local', kind: 'customer' }];
    const row: ConnectProjectFolderRow = { id: 'link', projectId: 'p', name: 'Plant', folderName: 'plant',
      state: 'ready', canonicalPathKey: '', hasConnectConfig: false };
    for (const status of ['available', 'offline', 'available'] as const) {
      const merged = projectRowsWithConnect([], browser, { status, rows: [row] });
      expect(merged.every(r => r.kind === 'customer')).toBe(true);
    }
    expect(projectRowsWithConnect([], browser, { status: 'available', rows: [{ ...row, kind: 'library' }] })[0]?.kind).toBe('library');
    expect(projectRowsWithConnect([], browser, { status: 'available', rows: [{ ...row, kind: null }] })[0]?.kind).toBeUndefined();
  });
});
