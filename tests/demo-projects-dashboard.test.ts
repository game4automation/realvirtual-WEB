// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Plan-2331 §9.4 (loading `demo-projects.json`) and §10.4.3 (bundled projects
 * in the Projects list, rebuilt after Erweiterung B). As in
 * projects-dashboard-linked.test.tsx, the host cannot be mounted: it imports
 * the viewer and private editor. The test renders the real list with the rows
 * the host builds (`bundled-project-rows.ts`), routes a click through the real
 * `openProjectById`, and indexes a member through the real writer.
 */
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { loadDemoProjects, type DemoProjectEntry } from '../src/core/project/rv-demo-projects';
import {
  bundledProjectRows, rowOpenBackend, type BundledRowSource,
} from '../src/core/hmi/projects/bundled-project-rows';
import { openProjectById } from '../src/core/hmi/projects/open-project-by-id';
import { DEMO_PROJECT_ID, DEMO_PROJECT_NAME } from '../src/core/project/backends/bundled-backend';
import { WORKSPACE_DEFAULT_PROJECT_ID } from '../src/core/project/rv-workspace-default';
import { indexBundledProject } from '../src/core/project/rv-model-index-writer';
import { modelIndexKey, type ModelIndexSnapshot } from '../src/core/project/rv-model-index';
import { buildModelSearchIndex, searchModelIndex } from '../src/core/project/rv-model-search';
import type { RvProject } from '../src/core/project/rv-project-types';

vi.mock('../src/core/engine/rv-local-filesystem', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/engine/rv-local-filesystem')>(),
  isSupported: () => true,
}));

const { ProjectsList } = await import('../src/core/hmi/projects/ProjectsList');
const { LS_KEY_LINKED_PROJECTS, readLinkedProjects } = await import('../src/core/project/rv-project-linked');

const BASE = 'https://web.realvirtual.io/demo/';
const CELL: DemoProjectEntry = {
  code: 'sample-cell', name: 'Sample cell', href: 'projects/sample-cell/',
  thumbnail: 'projects/sample-cell/.thumbnails/start.png',
};
const LINE: DemoProjectEntry = {
  code: 'sample-line', name: 'Sample line', href: 'projects/sample-line/',
};
const ENTRIES = [CELL, LINE];
const CELL_ID = 'prj_sample_cell';
const MEMBERS: BundledRowSource[] = [
  { projectId: DEMO_PROJECT_ID, name: DEMO_PROJECT_NAME, isDemo: true },
  { projectId: CELL_ID, name: 'Sample cell', isDemo: false },
];
const noop = () => {};
const listProps = {
  activeProjectId: null,
  modeLocked: false,
  onOpenProject: noop,
  onAdd: noop,
  onNew: noop,
  onLocate: noop,
  onRemove: noop,
  onRenameProject: noop,
  onDeleteProject: noop,
};

function fetchList(data: unknown, status = 200) {
  return vi.fn<typeof fetch>().mockImplementation(async () => new Response(JSON.stringify(data), {
    status, headers: { 'content-type': 'application/json' },
  }));
}

beforeEach(() => { localStorage.removeItem(LS_KEY_LINKED_PROJECTS); });
afterEach(() => {
  cleanup();
  localStorage.removeItem(LS_KEY_LINKED_PROJECTS);
  vi.restoreAllMocks();
});

describe('served demo catalogue (§9.4)', () => {
  it('loads valid entries next to index.html with revalidation', async () => {
    const fetchImpl = fetchList({ schemaVersion: 1, projects: ENTRIES });
    expect(await loadDemoProjects(fetchImpl, `${BASE}index.html`)).toEqual(ENTRIES);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = fetchImpl.mock.calls[0];
    expect(String(url)).toBe(`${BASE}demo-projects.json`);
    expect(options).toEqual({ cache: 'no-cache' });
  });

  it('returns no entries for a missing list', async () => {
    expect(await loadDemoProjects(fetchList({}, 404), BASE)).toEqual([]);
  });

  it('returns no entries for non-JSON, broken JSON or a rejected fetch', async () => {
    for (const text of ['<!doctype html>', '{"schemaVersion":']) {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(text));
      expect(await loadDemoProjects(fetchImpl, BASE)).toEqual([]);
    }
    expect(await loadDemoProjects(vi.fn<typeof fetch>().mockRejectedValue(new Error('offline')), BASE))
      .toEqual([]);
  });

  it.each([
    null, [], {}, { schemaVersion: '1', projects: ENTRIES },
    { schemaVersion: 2, projects: ENTRIES }, { schemaVersion: 1, projects: {} },
  ])('ignores an invalid schema: %j', async (data) => {
    expect(await loadDemoProjects(fetchList(data), BASE)).toEqual([]);
  });

  it.each([
    'elsewhere/sample-cell/', 'projects/sample-line/', '/projects/sample-cell/',
    'https://cdn.example.test/projects/sample-cell/', '//cdn.example.test/projects/sample-cell/',
    'projects/sample-cell/../sample-line/', 'projects/sample-cell/%2e%2e/',
    'projects/sample-cell', 'projects/sample-cell/?mode=hmi',
  ])('drops an entry with a non-canonical href: %s', async (href) => {
    const fetchImpl = fetchList({ schemaVersion: 1, projects: [{ ...CELL, href }] });
    expect(await loadDemoProjects(fetchImpl, BASE)).toEqual([]);
  });

  it('drops invalid entries and duplicate codes, keeping the first valid entry', async () => {
    const projects = [
      null, 'bad', {}, { ...CELL, code: 'UPPER' }, { ...CELL, code: 'x' },
      { ...CELL, code: '../escape' }, { ...CELL, code: 'a'.repeat(64) },
      { ...CELL, href: 'outside/' }, CELL, { ...CELL, name: 'Duplicate' }, LINE,
    ];
    expect(await loadDemoProjects(fetchList({ schemaVersion: 1, projects }), BASE)).toEqual(ENTRIES);
  });

  it.each(['', '  ', null, 42])('uses the code for an invalid name: %j', async (name) => {
    expect(await loadDemoProjects(fetchList({ schemaVersion: 1, projects: [{ ...LINE, name }] }), BASE))
      .toEqual([{ ...LINE, name: LINE.code }]);
  });

  it.each([
    '/projects/sample-line/preview.png', 'https://cdn.example.test/preview.png',
    'projects/sample-cell/preview.png', 'projects/sample-line/../preview.png',
    'projects/sample-line/%2e%2e/preview.png', 'projects/sample-line/..%2fpreview.png',
    'projects/sample-line/..\\preview.png', 'projects/sample-line/', 42,
  ])('drops only an unsafe thumbnail: %s', async (thumbnail) => {
    expect(await loadDemoProjects(fetchList({ schemaVersion: 1, projects: [{ ...LINE, thumbnail }] }), BASE))
      .toEqual([LINE]);
  });

  it('never throws for an invalid base URL', async () => {
    const fetchImpl = fetchList({ schemaVersion: 1, projects: ENTRIES });
    expect(await loadDemoProjects(fetchImpl, 'not an absolute URL')).toEqual([]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('bundled projects in the Projects list (§10.4.3, B4/B5)', () => {
  it('builds one BUNDLED row per registry member, the demo first and unchanged', () => {
    expect(bundledProjectRows(MEMBERS)).toEqual([
      { id: DEMO_PROJECT_ID, name: DEMO_PROJECT_NAME, caption: 'realvirtual demo scenes & library', hint: 'bundled' },
      { id: CELL_ID, name: 'Sample cell', caption: 'Bundled demo project', hint: 'bundled' },
    ]);
  });

  it('renders the member under BUNDLED with the BUNDLED badge and the row menu', () => {
    render(React.createElement(ProjectsList, {
      ...listProps, rows: bundledProjectRows(MEMBERS), onRegenerateThumbnails: vi.fn(),
    }));
    const demoRow = screen.getByTestId(`project-row-${DEMO_PROJECT_ID}`);
    const row = screen.getByTestId(`project-row-${CELL_ID}`);
    expect(screen.getAllByTestId(`project-row-${CELL_ID}`)).toHaveLength(1);
    expect(row.parentElement).toBe(demoRow.parentElement);
    expect(within(row).getByText('BUNDLED')).toBeTruthy();
    expect(within(row).queryByText('DEMO')).toBeNull();
    expect(screen.getByRole('button', { name: 'Project actions for Sample cell' })).toBeTruthy();
    expect(screen.getByRole('button', { name: `Project actions for ${DEMO_PROJECT_NAME}` })).toBeTruthy();
  });

  it('a click opens the member in the app through openBundledProject — no navigation, no link', async () => {
    const before = window.location.href;
    const store = {
      openBundledProject: vi.fn(async () => true),
      openWorkspaceProject: vi.fn(async () => true),
      openRecentProject: vi.fn(async () => true),
      openProjectFolder: vi.fn(async () => true),
    };
    const results: Promise<unknown>[] = [];
    const onOpenProject = (id: string) => {
      results.push(openProjectById(
        { projectId: id, backend: rowOpenBackend(id, { isLinked: false, members: MEMBERS }) },
        { currentProject: () => null, isLinked: () => false,
          resolveLinkedOpen: async () => ({ kind: 'missing' as const }), store },
      ));
    };
    render(React.createElement(ProjectsList, { ...listProps, rows: bundledProjectRows(MEMBERS), onOpenProject }));
    fireEvent.click(within(screen.getByTestId(`project-row-${CELL_ID}`)).getAllByRole('button')[0]);
    expect(await results[0]).toBe('opened');
    expect(store.openBundledProject).toHaveBeenCalledOnce();
    expect(store.openBundledProject).toHaveBeenCalledWith(CELL_ID, expect.objectContaining({ openId: expect.any(Number) }));
    expect(store.openRecentProject).not.toHaveBeenCalled();
    expect(window.location.href).toBe(before);
    expect(readLinkedProjects()).toEqual([]);
  });

  it('routes the Browser project row to the browser backend', () => {
    expect(rowOpenBackend(WORKSPACE_DEFAULT_PROJECT_ID, { isLinked: false, members: MEMBERS })).toBe('browser');
  });

  it('a linked folder with the same id stays a folder open; unknown ids are folders', () => {
    expect(rowOpenBackend(CELL_ID, { isLinked: false, members: MEMBERS })).toBe('bundled');
    expect(rowOpenBackend(CELL_ID, { isLinked: true, members: MEMBERS })).toBe('folder');
    expect(rowOpenBackend('prj_local', { isLinked: true, members: MEMBERS })).toBe('folder');
    expect(rowOpenBackend('prj_unknown', { isLinked: false, members: MEMBERS })).toBe('folder');
  });

  it('marks the open member OPEN in exactly one row', () => {
    render(React.createElement(ProjectsList, {
      ...listProps, rows: bundledProjectRows(MEMBERS), activeProjectId: CELL_ID,
    }));
    expect(within(screen.getByTestId(`project-row-${CELL_ID}`)).getByText('OPEN')).toBeTruthy();
    expect(screen.getAllByText('OPEN')).toHaveLength(1);
  });

  it('the model search finds the member\'s documents under its own bundled group', async () => {
    const manifest = {
      schemaVersion: 2, id: CELL_ID, name: 'sample-cell',
      documents: [{ id: 'doc_cell', name: 'Sample cell', path: 'models/cell.glb' }],
    } as unknown as RvProject;
    const written: ModelIndexSnapshot[] = [];
    await indexBundledProject({ readManifest: async () => manifest }, {
      read: async () => null,
      put: async (s) => { written.push(s); return true; },
      now: () => '2026-11-10T00:00:00.000Z',
    });
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({ backend: 'bundled', projectId: CELL_ID, source: 'bundled' });
    expect(written[0].manifestSha).toMatch(/^[0-9a-f]{64}$/);
    const groups = bundledProjectRows(MEMBERS).map(r => ({ key: modelIndexKey('bundled', r.id), name: r.name }));
    const result = searchModelIndex(buildModelSearchIndex(written, groups), 'cell');
    expect(result.groups.map(g => [g.projectId, g.backend])).toEqual([[CELL_ID, 'bundled']]);
    expect(result.groups[0].hits[0].entry.doc.id).toBe('doc_cell');
  });
});
