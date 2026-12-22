// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { createConnectFolderOps, type ConnectOpsSession } from '../src/core/project/connect/connect-folder-ops';
import { newProject } from '../src/core/project/rv-project-types';
import { ConnectFolderError } from '../src/core/project/connect/connect-folder-errors';

const enc = (text: string) => new TextEncoder().encode(text);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function opened(overrides: Partial<ConnectOpsSession> = {}) {
  const project = newProject('Cell');
  const session: ConnectOpsSession = {
    folderId: 'lpf_cell', canonicalPathKey: 'cell',
    write: vi.fn(async () => ({ revision: 'own-revision' })),
    remove: vi.fn(async () => {}),
    readBlob: vi.fn(async () => { throw new Error('No fresh manifest read'); }),
    tree: async () => ({ complete: true }),
    ...overrides,
  };
  const ops = createConnectFolderOps(session);
  ops.rememberManifest(project);
  return { ops, session, project };
}

describe('CONNECT manifest queue and save lifetime', () => {
  // Manifest write failures require a real content change; unchanged manifests are not written.
  it('a DOMException stays intact and its saved-byte fact survives the save scope', async () => {
    const original = new DOMException('The disk is full', 'QuotaExceededError');
    const { ops } = opened({ write: async path => {
      if (path === 'project.json') throw original;
      return { revision: 'written-document' };
    } });
    ops.beginSave();
    try {
      await ops.writeDocument('one.glb', enc('one'), 'create');
      const error = await ops.updateManifest('', p => ({ ...p!, name: 'Updated cell' })).catch(e => e);
      expect(error).toBe(original);
      expect(ops.saveFailure(error)).toMatch(/^Saved files, project list not updated: /);
      expect(original.message).toBe('The disk is full');
    } finally { ops.finishSave(); }
    expect(ops.saveFailure(original)).toMatch(/^Saved files, project list not updated: /);
  });

  it('a CONNECT error retains its class and all protocol fields after earlier bytes were committed', async () => {
    const original = Object.freeze(Object.assign(new ConnectFolderError('LOCKED', 423, 'Still locked', 'current'), { retryAfter: 7 }));
    const { ops } = opened({ write: async path => {
      if (path === 'two.glb') throw original;
      return { revision: 'written-document' };
    } });
    ops.beginSave();
    try {
      await ops.writeDocument('one.glb', enc('one'), 'create');
      const error = await ops.writeDocument('two.glb', enc('two'), 'create').catch(e => e);
      expect(error).toBe(original);
      expect(error).toBeInstanceOf(ConnectFolderError);
      expect(error).toMatchObject({ code: 'LOCKED', status: 423, currentRevision: 'current', retryAfter: 7, message: 'Still locked' });
    } finally { ops.finishSave(); }
    expect(ops.saveFailure(original)).toMatch(/^Saved files, project list not updated: /);
  });

  it('a standalone operation finishing after beginSave does not clear the new save state', async () => {
    const entered = deferred();
    const release = deferred();
    const { ops } = opened({ write: async path => {
      if (path === 'lone.glb') { entered.resolve(); await release.promise; }
      if (path === 'project.json') throw new ConnectFolderError('LOCKED', 423);
      return { revision: 'written-document' };
    } });
    const lone = ops.writeDocument('lone.glb', enc('lone'), 'create');
    await entered.promise;
    ops.beginSave();
    try {
      await ops.writeDocument('inside.glb', enc('inside'), 'create');
      release.resolve();
      await lone;
      await expect(ops.updateManifest('', p => ({ ...p!, name: 'Updated cell' }))).rejects.toMatchObject({ code: 'LOCKED' });
      expect(ops.saveFailure(new Error('failed manifest'))).toMatch(/^Saved files, project list not updated: /);
    } finally { release.resolve(); await lone; ops.finishSave(); }
  });

  it.each(['document', 'manifest'] as const)('AbortError from a later %s write is rethrown unchanged', async target => {
    const original = new DOMException('Cancelled by the caller', 'AbortError');
    const { ops } = opened({ write: async path => {
      if (path === 'two.glb' || path === 'project.json') throw original;
      return { revision: 'written-document' };
    } });
    ops.beginSave();
    try {
      await ops.writeDocument('one.glb', enc('one'), 'create');
      const failed = target === 'document' ? ops.writeDocument('two.glb', enc('two'), 'create') : ops.updateManifest('', p => ({ ...p!, name: 'Updated cell' }));
      await expect(failed).rejects.toBe(original);
      expect(original.message).toBe('Cancelled by the caller');
    } finally { ops.finishSave(); }
  });

  it('an apply callback failure is rethrown unchanged even after committed bytes', async () => {
    const original = new Error('The mutation was refused by its caller');
    const { ops, session } = opened();
    ops.beginSave();
    try {
      await ops.writeDocument('one.glb', enc('one'), 'create');
      await expect(ops.updateManifest('', () => { throw original; })).rejects.toBe(original);
      expect(original.message).toBe('The mutation was refused by its caller');
      expect(session.write).toHaveBeenCalledOnce();
    } finally { ops.finishSave(); }
  });

  it('finishing an inner save preserves committed bytes until the outermost save finishes', async () => {
    const { ops } = opened({ write: async path => {
      if (path === 'project.json') throw new ConnectFolderError('LOCKED', 423);
      return { revision: 'written-document' };
    } });
    ops.beginSave();
    ops.beginSave();
    try {
      await ops.writeDocument('one.glb', enc('one'), 'create');
      ops.finishSave();
      await expect(ops.updateManifest('', p => ({ ...p!, name: 'Updated cell' })))
        .rejects.toMatchObject({ code: 'LOCKED' });
    } finally { ops.finishSave(); }
    expect(ops.saveFailure(new Error('later'))).toBeNull();
  });

});
