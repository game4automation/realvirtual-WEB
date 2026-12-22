// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { Object3D } from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { prepareShareBytes, SHARE_PLACEMENTS_BLOCKED, type ShareDocumentSource } from '../src/core/share/rv-share-bytes';
import { ShareCurrentModelDialog } from '../src/core/share/ShareCurrentModelDialog';
import { receiverModes } from './helpers/receiver-lock-fixture';
import { savedDocumentShareBytes, viewerShareBytesDeps } from '../src/core/share/rv-share-source';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { base64UrlToBytes, decryptGlb, isEncryptedEnvelope } from '../src/core/persistence/rv-crypto-utils';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { configureShareApi, SHARE_DRAFT_KEY } from '../src/core/share/rv-share-session';
import { MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import type { RVViewer } from '../src/core/rv-viewer';
import { setActiveDocumentView, resetActiveDocumentViewForTests } from '../src/core/editor/active-document-view';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { getPendingSaveDialog, resetSaveDialogsForTests } from '../src/core/hmi/scene/save-dialog-store';

afterEach(() => {
  cleanup(); resetActiveDocumentViewForTests(); resetSaveDialogsForTests(); setOpenDocumentBase(null);
  clearShareConsent(); localStorage.removeItem(SHARE_DRAFT_KEY); localStorage.removeItem(MY_SHARES_KEY); vi.restoreAllMocks();
});

function source() {
  let saved = shareGlbBytes({ nodes: [{ name: 'Saved base' }] });
  const getSavedBytes = vi.fn(async () => saved);
  const doc: ShareDocumentSource = {
    key: 'doc-1', name: 'Machine', dirty: false, busy: false, hasPlacements: false,
    getSavedBytes,
    save: vi.fn(async () => {
      saved = shareGlbBytes({ nodes: [{ name: 'Saved change' }] });
      doc.dirty = false;
      return { status: 'saved' as const };
    }),
  };
  return { doc, getSavedBytes, deps: { document: () => doc, loadedFile: () => null } };
}

describe('plan-2250 9.12: saved state only', () => {
  for (const kind of ['scene', 'editor', 'file']) {
    // plan-2327 NFR memory: the bytes are handed over unstamped; the share dialog
    // stamps exactly once (covered below, after decrypting what was uploaded).
    it(`${kind} bytes equal the saved base, unstamped`, async () => {
      const { doc, deps, getSavedBytes } = source();
      const base = await getSavedBytes();
      if (kind === 'editor') doc.share = { getBytes: getSavedBytes, suggestedName: 'Editor', level: 'assembly' };
      const selected = kind === 'file'
        ? { document: () => null, loadedFile: () => ({ bytes: base, name: 'File' }) } : deps;
      const result = await prepareShareBytes(selected, 100_000);
      expect(result.status).toBe('ready');
      if (result.status !== 'ready') throw new Error('Expected ready');
      const json = parseGlbChunks(result.bytes).json;
      expect(json).toEqual(parseGlbChunks(base).json);
      expect(JSON.stringify(json)).not.toMatch(/_rvSynthetic|partition|chunk/i);
    });
  }

  it('gives the active share capability priority over the scene byte reader', async () => {
    const { doc, deps, getSavedBytes } = source();
    const editorBytes = shareGlbBytes({ nodes: [{ name: 'Editor document' }] });
    const getBytes = vi.fn(async () => editorBytes);
    doc.share = { getBytes, suggestedName: 'Editor', level: 'assembly' };
    await prepareShareBytes(deps, 100_000);
    expect(getBytes).toHaveBeenCalledOnce();
    expect(getSavedBytes).not.toHaveBeenCalled();
  });

  for (const kind of ['scene', 'editor']) it(`asks for Save and share before reading dirty ${kind} bytes, then reads the completed save`, async () => {
    const { doc, deps, getSavedBytes } = source();
    if (kind === 'editor') doc.share = { getBytes: getSavedBytes, suggestedName: 'Editor', level: 'assembly' };
    doc.dirty = true;
    expect(await prepareShareBytes(deps, 100_000)).toEqual({ status: 'needs-save' });
    expect(getSavedBytes).not.toHaveBeenCalled();
    expect(doc.save).not.toHaveBeenCalled();
    const result = await prepareShareBytes(deps, 100_000, true);
    expect(doc.save).toHaveBeenCalledOnce();
    if (result.status !== 'ready') throw new Error('Expected ready');
    expect(parseGlbChunks(result.bytes).json.nodes).toEqual([{ name: 'Saved change' }]);
  });

  for (const kind of ['scene', 'editor']) it(`cancelling the normal ${kind} save never prepares bytes for upload`, async () => {
    const { doc, deps, getSavedBytes } = source();
    if (kind === 'editor') doc.share = { getBytes: getSavedBytes, suggestedName: 'Editor', level: 'assembly' };
    doc.dirty = true;
    doc.save = vi.fn(async () => ({ status: 'cancelled' as const }));
    expect(await prepareShareBytes(deps, 100_000, true)).toEqual({ status: 'cancelled' });
    expect(getSavedBytes).not.toHaveBeenCalled();
  });

  it('blocks placements in both current document facts and saved JSON; permits embedded references', async () => {
    const { doc, deps } = source();
    doc.hasPlacements = true;
    expect(await prepareShareBytes(deps, 100_000)).toEqual({ status: 'blocked', message: SHARE_PLACEMENTS_BLOCKED });
    doc.hasPlacements = false;
    for (const embedded of [false, true]) {
      doc.getSavedBytes = async () => shareGlbBytes({ nodes: [{ extras: { realvirtual: {
        AssetReference: { assetId: 'asset-1', embedded },
      } } }] });
      expect((await prepareShareBytes(deps, 100_000)).status).toBe(embedded ? 'ready' : 'blocked');
    }
  });

  it('checks the size before opening the upload form', async () => {
    const { deps } = source();
    expect(await prepareShareBytes(deps, 1)).toEqual({ status: 'blocked', message: 'The file is larger than the upload limit.' });
    expect(await prepareShareBytes({ document: () => null, loadedFile: () => null }, 100_000))
      .toEqual({ status: 'blocked', message: 'Drop a .glb to share it' });
  });

  for (const mode of ['planner', 'editor']) it(`reads the persisted ${mode} document while the viewer contains synthetic baked objects`, async () => {
    const base = { kind: 'document' as const, documentId: 'doc-1', name: 'Machine', path: 'models/machine.glb' };
    const original = shareGlbBytes({ nodes: [{ name: 'Saved base' }] });
    const project = installFakeDocumentProject({ files: { [base.path]: new Uint8Array(original) } });
    try {
      setOpenDocumentBase(base);
      const liveExport = vi.fn(async () => { throw new Error('A live tree export must not be used for sharing'); });
      setActiveDocumentView({ name: 'Machine', sourceMode: mode, dirty: false, busy: false,
        stackDirty: false, stale: false, saveVerb: 'save', crumbs: [],
        actions: { save: async () => ({ status: 'no-op' }),
          ...(mode === 'editor' ? { share: { suggestedName: 'Machine', level: 'assembly', getBytes: liveExport } } : {}) } });
      const root = new Object3D();
      const synthetic = new Object3D();
      synthetic.name = 'partition-chunk'; synthetic.userData._rvSynthetic = true; root.add(synthetic);
      const viewer = { modes: { activeMode: mode }, currentModelRoot: root } as RVViewer;
      expect(await savedDocumentShareBytes(base)).toEqual(original);
      const result = await prepareShareBytes(viewerShareBytesDeps(viewer), 100_000);
      if (result.status !== 'ready') throw new Error('Expected ready');
      expect(parseGlbChunks(result.bytes).json.nodes).toEqual([{ name: 'Saved base' }]);
      expect(project.writes).toHaveLength(0);
      expect(liveExport).not.toHaveBeenCalled();
    } finally { project.restore(); }
  });

  it('shows Save and share, and a cancelled save makes no upload request', async () => {
    const { doc, deps } = source(); doc.dirty = true;
    doc.save = vi.fn(async () => ({ status: 'cancelled' as const }));
    const stub = new ShareBackendStub({ altchaTestMode: true });
    const fetchImpl = vi.fn(stub.fetch);
    const restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl });
    const onClose = vi.fn();
    try {
      render(createElement(ShareCurrentModelDialog, { viewer: { modes: receiverModes() } as RVViewer, deps, onClose }));
      fireEvent.click(await screen.findByRole('button', { name: 'Save and share' }));
      await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
      expect(fetchImpl.mock.calls.every(([url]) => !String(url).includes('/uploads'))).toBe(true);
      expect(screen.queryByTestId('share-dialog')).toBeNull();
    } finally { restore(); }
  });

  it('supplies the normal shared name prompt when a scene save needs one', async () => {
    setOpenDocumentBase({ kind: 'document', documentId: 'doc-1', path: 'machine.glb', name: 'Machine' });
    setActiveDocumentView({ name: 'Machine', sourceMode: 'planner', dirty: true, busy: false,
      stackDirty: true, stale: false, saveVerb: 'save-into-project', crumbs: [],
      actions: { save: async prompt => {
        const name = await prompt!('Machine', 'Save scene');
        return name === null ? { status: 'cancelled' } : { status: 'saved' };
      } } });
    const viewer = { modes: { activeMode: 'planner' } } as RVViewer;
    const saving = viewerShareBytesDeps(viewer).document()!.save();
    const prompt = getPendingSaveDialog();
    expect(prompt?.kind).toBe('name');
    if (prompt?.kind !== 'name') throw new Error('Expected the normal save name prompt');
    prompt.resolve(null);
    expect(await saving).toEqual({ status: 'cancelled' });
  });

  it('saves through the document action and uploads only the newly saved stamped GLB', async () => {
    const { doc, deps } = source(); doc.dirty = true;
    const stub = new ShareBackendStub({ altchaTestMode: true });
    const fetchImpl = vi.fn(stub.fetch);
    const restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl });
    try {
      render(createElement(ShareCurrentModelDialog, { viewer: { modes: receiverModes() } as RVViewer, deps, onClose: vi.fn() }));
      fireEvent.click(await screen.findByRole('button', { name: 'Save and share' }));
      await screen.findByTestId('share-dialog');
      await waitFor(() => expect(screen.getByTestId('share-limits').textContent).toContain('Maximum file size:'));
      fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
      fireEvent.click(screen.getByTestId('share-terms'));
      fireEvent.click(screen.getByTestId('share-submit'));
      const link = await screen.findByTestId('share-link', undefined, { timeout: 30_000 }) as HTMLInputElement;
      expect(doc.save).toHaveBeenCalledOnce();
      const put = fetchImpl.mock.calls.find(([, init]) => init?.method === 'PUT');
      expect(put).toBeTruthy();
      // plan-2327: only the RVE1 envelope is uploaded; it decrypts to the stamped saved GLB.
      const envelope = put![1]!.body as ArrayBuffer;
      expect(isEncryptedEnvelope(envelope)).toBe(true);
      const fragment = new URLSearchParams(new URL(link.value).hash.slice(1));
      const plain = await decryptGlb(envelope, fragment.get('pw')!, base64UrlToBytes(fragment.get('k')!));
      const json = parseGlbChunks(plain).json;
      expect(json.nodes).toEqual([{ name: 'Saved change' }]);
      expect(json.asset).toEqual({ version: '2.0', generator: `realvirtual WEB ${__RV_VERSION__}` });
    } finally { restore(); }
  });

  it('shows the placement refusal before contacting the share service', async () => {
    const { doc, deps } = source(); doc.hasPlacements = true;
    const stub = new ShareBackendStub();
    const fetchImpl = vi.fn(stub.fetch);
    const restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl });
    try {
      render(createElement(ShareCurrentModelDialog, { viewer: { modes: receiverModes() } as RVViewer, deps, onClose: vi.fn() }));
      expect(await screen.findByText(SHARE_PLACEMENTS_BLOCKED)).toBeTruthy();
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally { restore(); }
  });
});
