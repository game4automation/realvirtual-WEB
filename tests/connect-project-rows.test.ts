// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2394 Phase 4 (9.5) — the CONNECT list source in the Projects list (E8, §2.7, §3.3).
 * Precedence bundled > CONNECT > browser folder; states ready / missing / offline / unapproved;
 * the browser row of the same project comes back when the CONNECT row cannot be used.
 */

import { describe, expect, it } from 'vitest';
import {
  CONNECT_CONFIG_NOT_LOADED,
  connectFolderIdOfRow,
  projectRowsWithConnect,
  projectStatesWithConnect,
  readyConnectFolderId,
} from '../src/core/hmi/projects/bundled-project-rows';
import { ConnectFolderClient } from '../src/core/project/connect/connect-folder-client';
import type { ProjectListRow } from '../src/core/hmi/projects/ProjectsList';
import type { ConnectProjectFolderRow } from '../src/core/project/connect/connect-folder-types';

const bundled: ProjectListRow[] = [{ id: 'prj_sample', name: 'Demo', hint: 'bundled' }];
const browser: ProjectListRow[] = [
  { id: 'prj_ur10e', name: 'UR10e (browser)', hint: 'local', canManage: true, canUnlink: true },
  { id: 'prj_festo', name: 'Festo', hint: 'local', canManage: true, canUnlink: true },
];

function link(id: string, projectId: string, state: ConnectProjectFolderRow['state'] = 'ready', extra: Partial<ConnectProjectFolderRow> = {}): ConnectProjectFolderRow {
  return { id, projectId, name: projectId, folderName: projectId, canonicalPathKey: `k-${id}`, hasConnectConfig: false, state, ...extra };
}

describe('projectRowsWithConnect', () => {
  it('orders bundled, then CONNECT, then browser folders', () => {
    const rows = projectRowsWithConnect(bundled, browser, { status: 'available', rows: [link('lpf_1', 'prj_new')] });
    expect(rows.map(r => r.id)).toEqual(['prj_sample', 'connect:lpf_1', 'prj_ur10e', 'prj_festo']);
    expect(rows[1]).toMatchObject({ hint: 'connect', projectId: 'prj_new', canManage: false, canUnlink: false, state: 'ready' });
  });

  it('a ready CONNECT link hides the browser row of the same project (shown once, CONNECT wins)', () => {
    const rows = projectRowsWithConnect(bundled, browser, { status: 'available', rows: [link('lpf_1', 'prj_ur10e')] });
    expect(rows.map(r => r.id)).toEqual(['prj_sample', 'connect:lpf_1', 'prj_festo']);
    expect(rows[1].name).toBe(browser[0].name);
  });

  it('keeps the browser display name even when its handle is no longer stored', () => {
    const rows = projectRowsWithConnect([], [], { status: 'available', rows: [link('lpf_1', 'prj_ur10e')] }, browser);
    expect(rows).toHaveLength(1);
    expect(rows[0].name).toBe(browser[0].name);
  });

  it.each(['missing', 'unapproved'] as const)('a %s CONNECT link explains itself and the browser row comes back', (state) => {
    const rows = projectRowsWithConnect(bundled, browser, { status: 'available', rows: [link('lpf_1', 'prj_ur10e', state)] });
    expect(rows.find(r => r.id === 'connect:lpf_1')?.state).toBe(state);
    expect(rows.some(r => r.id === 'prj_ur10e')).toBe(true);
  });

  it('CONNECT offline: its last rows read offline and the browser row comes back', () => {
    const rows = projectRowsWithConnect(bundled, browser, { status: 'offline', rows: [link('lpf_1', 'prj_ur10e')] });
    expect(rows.find(r => r.id === 'connect:lpf_1')?.state).toBe('offline');
    expect(rows.some(r => r.id === 'prj_ur10e')).toBe(true);
  });

  it('CONNECT unavailable (another origin, an old CONNECT): exactly the browser list', () => {
    expect(projectRowsWithConnect(bundled, browser, { status: 'unavailable', rows: [] })).toEqual([...bundled, ...browser]);
  });

  it('a CONNECT link of a bundled project id is not listed (bundled wins)', () => {
    const rows = projectRowsWithConnect(bundled, browser, { status: 'available', rows: [link('lpf_1', 'prj_sample')] });
    expect(rows.some(r => r.id === 'connect:lpf_1')).toBe(false);
  });

  // 6.10.1 (Thomas 2026-12-02, replaces the 2026-11-26 list rule "one row per project id"): in the
  // project LIST a CONNECT link is identified by its folder (link id = path), not by the project id.
  // Two git worktrees of one project are two rows. The project id keeps its meaning everywhere else.
  it('one row per CONNECT link: two folders with the same project id are both listed', () => {
    const rows = projectRowsWithConnect([], [], { status: 'available', rows: [link('lpf_1', 'p', 'missing'), link('lpf_2', 'p'), link('lpf_3', 'p')] });
    expect(rows.map(r => r.id)).toEqual(['connect:lpf_1', 'connect:lpf_2', 'connect:lpf_3']);
    expect(rows.map(r => r.state)).toEqual(['missing', 'ready', 'ready']);
  });

  it('same-named folders of one project id get captions that tell them apart', () => {
    const rows = projectRowsWithConnect([], [], { status: 'available', rows: [
      link('lpf_1', 'p', 'ready', { name: 'Twin', folderName: 'twin', canonicalPathKey: 'aaaaaaaa11112222' }),
      link('lpf_2', 'p', 'ready', { name: 'Twin', folderName: 'twin', canonicalPathKey: 'bbbbbbbb33334444' }),
    ] }, [{ id: 'p', name: 'Browser name', caption: 'browser-caption' }]);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map(r => r.caption)).size).toBe(2);
    // An ambiguous project id never borrows the browser row's name or caption (which copy would it be?).
    expect(rows.every(r => r.name === 'Twin')).toBe(true);
  });

  it('shows the folder path CONNECT reports as the caption', () => {
    const rows = projectRowsWithConnect([], [], { status: 'available', rows: [
      link('lpf_1', 'p', 'ready', { folderName: 'twin', path: 'C:\\development\\myproject-worktree1\\twin' }),
      link('lpf_2', 'p', 'ready', { folderName: 'twin', path: 'C:\\development\\myproject-worktree2\\twin' }),
    ] }, [{ id: 'p', name: 'Twin', caption: 'twin' }]);
    expect(rows.map(r => r.caption)).toEqual([
      'C:\\development\\myproject-worktree1\\twin', 'C:\\development\\myproject-worktree2\\twin']);
  });

  it('a browser row stays when several ready CONNECT links share its project id (no guessed equivalence)', () => {
    const rows = projectRowsWithConnect([], browser, { status: 'available', rows: [link('lpf_1', 'prj_ur10e'), link('lpf_2', 'prj_ur10e')] });
    expect(rows.map(r => r.id)).toEqual(['connect:lpf_1', 'connect:lpf_2', 'prj_ur10e', 'prj_festo']);
  });

  it('readyConnectFolderId never picks the first of several ready links', () => {
    const input = { status: 'available' as const, rows: [link('lpf_1', 'p'), link('lpf_2', 'p'), link('lpf_3', 'q', 'missing'), link('lpf_4', 'q')] };
    expect(readyConnectFolderId(input, 'p')).toBeNull();
    expect(readyConnectFolderId(input, 'q')).toBe('lpf_4');
    const states = projectStatesWithConnect(new Map([['p', 'missing' as const]]), input);
    expect(states.get('p')).toBe('missing');
    expect(states.get('q')).toBe('ready');
  });

  it('the CONNECT list keeps an optional clear path and ignores a non-string one', async () => {
    const body = { folders: [
      { id: 'lpf_1', projectId: 'p', name: 'Twin', folderName: 'twin', canonicalPathKey: 'k', state: 'ready', path: 'C:\\dev\\wt1\\twin' },
      { id: 'lpf_2', projectId: 'p', name: 'Twin', folderName: 'twin', canonicalPathKey: 'k2', state: 'ready', path: 42 },
    ] };
    const client = new ConnectFolderClient({
      pageOrigin: 'http://localhost:5100',
      fetch: async () => new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    });
    const rows = await client.list();
    expect(rows[0].path).toBe('C:\\dev\\wt1\\twin');
    expect('path' in rows[1]).toBe(false);
  });

  it('F9: a folder with connect/ carries the note that its CONNECT configuration is not loaded', () => {
    const rows = projectRowsWithConnect([], [], { status: 'available', rows: [link('lpf_1', 'p', 'ready', { hasConnectConfig: true }), link('lpf_2', 'q')] });
    expect(rows[0].note).toBe(CONNECT_CONFIG_NOT_LOADED);
    expect(rows[1].note).toBeNull();
  });

  it('connectFolderIdOfRow reads the link id back, and nothing for other rows', () => {
    expect(connectFolderIdOfRow('connect:lpf_9')).toBe('lpf_9');
    expect(connectFolderIdOfRow('prj_festo')).toBeNull();
  });
});
