// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 P1 — the author's share dialog for a model with placements:
 *
 *  - the package line (files, placed assets, size of today's budget, receiver note);
 *  - the progress while the package is collected (running-operation, ui-surfaces W4);
 *  - the three refusals: too large (envelope budget), a placed asset that cannot be
 *    found (the dialog only says so and points to Problems, which holds the finding —
 *    N1/N4, real `buildSharePackage`), and the receiver export lock (plan-2563);
 *  - the existing "In this workspace" option stamps `shareMeta.mode` of the package,
 *    while every document inside the container stays byte-identical.
 *
 * `buildSharePackage` is stubbed only where the test needs the timing or the size; the
 * refusal "asset missing" runs the real author against a viewer whose loader resolves
 * nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ShareCurrentModelDialog } from '../src/core/share/ShareCurrentModelDialog';
import { SHARE_PACKAGE_RECEIVER_NOTE } from '../src/core/share/ShareDialog';
import { buildSharePackage } from '../src/core/share/rv-share-package-author';
import { SHARE_BUNDLE_GENERATOR, writeShareBundle, type ShareBundleManifest } from '../src/core/share/rv-share-bundle';
import { configureShareApi, clearShareDraft, SHARE_EMAIL_KEY } from '../src/core/share/rv-share-session';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import { MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import { SHARED_MODEL_EXPORT_REFUSAL } from '../src/core/share/rv-share-store';
import { clearReceiverRestrictions, setReceiverRestrictions } from '../src/core/share/rv-receiver-restrictions';
import { base64UrlToBytes, decryptGlb } from '../src/core/persistence/rv-crypto-utils';
import { parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import type { ShareBytesDeps, ShareDocumentSource } from '../src/core/share/rv-share-bytes';
import type { RVViewer } from '../src/core/rv-viewer';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { receiverModes } from './helpers/receiver-lock-fixture';

vi.mock('../src/core/share/rv-share-package-author', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/core/share/rv-share-package-author')>();
  return { ...real, buildSharePackage: vi.fn(real.buildSharePackage) };
});

const author = vi.mocked(buildSharePackage);
let realBuild: typeof buildSharePackage;
let restore: (() => void) | undefined;

beforeEach(async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.placements', 'share.modeLock']);
  realBuild = (await vi.importActual<typeof import('../src/core/share/rv-share-package-author')>('../src/core/share/rv-share-package-author')).buildSharePackage;
  author.mockReset();
});
afterEach(() => {
  cleanup(); restore?.(); restore = undefined; vi.unstubAllGlobals();
  clearShareDraft(); clearShareConsent(); clearReceiverRestrictions(); resetProblemsForTests();
  localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY);
  localStorage.removeItem('rv-active-mode');
});

/** The saved main document: one placement of `doc_robot`. */
const rootBytes = (): ArrayBuffer => shareGlbBytes({
  scenes: [{ nodes: [0] }],
  nodes: [{ name: 'R1', extras: { realvirtual: { AssetReference: { assetId: 'doc_robot' }, PlacementMeta: {} } } }],
});

/** The container of `rootBytes` and one robot document (`robotBytes` long). */
async function packageOf(root: ArrayBuffer, robotBytes = 0): Promise<{ bytes: ArrayBuffer; summary: Awaited<ReturnType<typeof buildSharePackage>>['summary'] }> {
  const robot = new Uint8Array(shareGlbBytes({ nodes: [{ name: 'Agilus' }], scenes: [{ nodes: [0] }] }, robotBytes));
  const written = await writeShareBundle({
    root: 'root', shareMeta: { generator: SHARE_BUNDLE_GENERATOR, name: 'Cell' }, placements: 1,
    documents: [
      { id: 'root', assetId: 'root', name: 'Cell', origin: 'project', bytes: new Uint8Array(root) },
      { id: 'd1', assetId: 'doc_robot', name: 'Agilus', origin: 'project', bytes: robot },
    ],
    resolve: [{ from: 'root', ref: { kind: 'doc', assetId: 'doc_robot' }, to: 'd1' }],
  });
  const out = new Uint8Array(written.byteLength);
  let at = 0;
  for (const part of written.parts) { out.set(part, at); at += part.byteLength; }
  return { bytes: out.buffer, summary: { files: 2, documents: 2, placements: 1, parts: [{ name: 'Agilus', origin: 'project' }] } };
}

function document(bytes: ArrayBuffer): ShareDocumentSource {
  return {
    key: 'doc-cell', name: 'Cell', dirty: false, busy: false, hasPlacements: true,
    getSavedBytes: async () => bytes.slice(0),
    save: async () => ({ status: 'saved' }) as never,
  };
}

function setup(maxFileBytes?: number) {
  const stub = new ShareBackendStub({ altchaTestMode: true, ...(maxFileBytes ? { maxFileBytes } : {}) });
  const fetchImpl = vi.fn(stub.fetch);
  restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl });
  return fetchImpl;
}

/** A viewer as the dialog and the author see it; the loader resolves nothing (`sourceOf` → null). */
function viewerWith(modes = receiverModes()): RVViewer {
  return {
    modes, currentModelRoot: null, currentModelUrl: 'cell.glb', currentModelScope: { providerId: 'project', sourceId: 'prj' },
    on: () => () => {}, placements: { sourceOf: () => null },
  } as unknown as RVViewer;
}

function renderDialog(root: ArrayBuffer, viewer = viewerWith()) {
  const deps: ShareBytesDeps = { document: () => document(root), loadedFile: () => null };
  render(<ShareCurrentModelDialog viewer={viewer} onClose={() => {}} deps={deps} />);
  return viewer;
}

async function submit(): Promise<void> {
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
  fireEvent.click(screen.getByTestId('share-terms'));
  await waitFor(() => expect((screen.getByTestId('share-submit') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByTestId('share-submit'));
}

describe('plan-2810 P1 — share dialog for a model with placements', () => {
  it('shows the progress while collecting, then the package line with size, budget and receiver note', async () => {
    setup();
    const root = rootBytes();
    const pkg = await packageOf(root);
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    author.mockImplementation(async (_viewer, bytes, name, opts) => {
      expect(name).toBe('Cell');
      expect(new Uint8Array(bytes)).toEqual(new Uint8Array(root));
      opts?.onProgress?.(1);
      opts?.onProgress?.(2);
      await gate;
      return pkg;
    });
    const viewer = renderDialog(root);
    expect(await screen.findByText('Collecting placed assets… 2 documents')).toBeTruthy();
    // The running operation blocks closing (ui-surfaces W4).
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
    expect(author).toHaveBeenCalledWith(viewer, expect.any(ArrayBuffer), 'Cell', expect.objectContaining({ onProgress: expect.any(Function) }));
    release();
    const line = await screen.findByTestId('share-package-line');
    // The size of today's budget follows once the upload limits are loaded.
    await waitFor(() => expect(line.textContent).toMatch(/^Package · 2 files · 1 placed asset · .+ of .+\. /));
    expect(line.textContent).toContain(SHARE_PACKAGE_RECEIVER_NOTE);
    expect(line.getAttribute('title')).toBe('Agilus — project asset');
    expect(screen.queryByTestId('share-too-large')).toBeNull();
  });

  it('refuses a package larger than the envelope budget and keeps the link button disabled', async () => {
    setup(256 * 1024);
    const root = rootBytes();
    const pkg = await packageOf(root, 400 * 1024);
    author.mockResolvedValue(pkg);
    renderDialog(root);
    const tooLarge = await screen.findByTestId('share-too-large');
    expect(tooLarge.textContent).toMatch(/too large to share/);
    fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
    fireEvent.click(screen.getByTestId('share-terms'));
    expect((screen.getByTestId('share-submit') as HTMLButtonElement).disabled).toBe(true);
  });

  it('a placed asset that cannot be found: the dialog refuses and points to Problems, which holds the finding', async () => {
    setup();
    author.mockImplementation((...args) => realBuild(...args));
    renderDialog(rootBytes());
    const alert = await screen.findByText(/could not be found/);
    expect(alert.textContent).toBe('Placed asset "doc_robot" could not be found. Details are in the Problems window.');
    const problem = getProblems().find(p => p.code === 'share-package');
    expect(problem?.id).toBe('share-package:missing:doc_robot');
    expect(problem?.severity).toBe('error');
    expect(screen.queryByTestId('share-package-line')).toBeNull();
  });

  it('Problems lifecycle (B09): a repeated refusal is ONE stable entry; a successful build and a document change remove it', async () => {
    let robotAvailable = false;
    const cleared = new Set<() => void>();
    const robot = shareGlbBytes({ nodes: [{ name: 'Agilus' }], scenes: [{ nodes: [0] }] });
    const viewer = {
      documentOpenId: 1, currentModelRoot: null, currentModelScope: null, currentModelUrl: 'cell.glb',
      on: (event: string, cb: () => void) => {
        if (event !== 'model-cleared') return () => {};
        cleared.add(cb);
        return () => { cleared.delete(cb); };
      },
      placements: {
        sourceOf: (ref: { catalogId?: string }) => (robotAvailable && ref.catalogId === 'doc_robot'
          ? { key: 'resolved:project:prj:doc_robot', resolve: async () => ({ url: 'rvtest:robot', bytes: () => robot.slice(0) }) }
          : null),
      },
    } as unknown as RVViewer;
    const entries = () => getProblems().filter(p => p.code === 'share-package');
    // The same refusal twice: exactly one entry with the stable id.
    await expect(realBuild(viewer, rootBytes(), 'Cell')).rejects.toThrow(/could not be found/);
    await expect(realBuild(viewer, rootBytes(), 'Cell')).rejects.toThrow(/could not be found/);
    expect(entries().map(p => p.id)).toEqual(['share-package:missing:doc_robot']);
    // Fixed: the next successful build removes it.
    robotAvailable = true;
    const built = await realBuild(viewer, rootBytes(), 'Cell');
    expect(built.summary.placements).toBe(1);
    expect(entries()).toEqual([]);
    // Refused again, then the open document changes: the producer removes its finding.
    robotAvailable = false;
    await expect(realBuild(viewer, rootBytes(), 'Cell')).rejects.toThrow(/could not be found/);
    expect(entries().length).toBe(1);
    for (const cb of [...cleared]) cb();
    expect(entries()).toEqual([]);
  });

  it('the receiver export lock refuses the hand-over of the package bytes', async () => {
    const fetchImpl = setup();
    const root = rootBytes();
    author.mockResolvedValue(await packageOf(root));
    renderDialog(root);
    await screen.findByTestId('share-package-line');
    // A switch to an export-locked receiver model while the dialog is open (plan-2563 F11).
    setReceiverRestrictions({ edit: false, export: true });
    await submit();
    expect((await screen.findByTestId('share-error')).textContent).toBe(SHARED_MODEL_EXPORT_REFUSAL);
    expect(fetchImpl.mock.calls.some(([, init]) => init?.method === 'PUT')).toBe(false);
  });

  it('share-dialog-mode-stamp for packages: "In this workspace" stamps shareMeta.mode, documents stay byte-identical', async () => {
    const fetchImpl = setup();
    const root = rootBytes();
    const pkg = await packageOf(root);
    author.mockResolvedValue({ bytes: pkg.bytes.slice(0), summary: pkg.summary });
    const modes = receiverModes();
    modes.register({ id: 'commissioning', label: 'Commissioning' });
    await modes.setMode('commissioning');
    renderDialog(root, viewerWith(modes));
    fireEvent.click(await screen.findByRole('radio', { name: 'In this workspace: Commissioning' }));
    await submit();
    const link = await screen.findByTestId('share-link', undefined, { timeout: 30_000 }) as HTMLInputElement;
    const envelope = fetchImpl.mock.calls.find(([, init]) => init?.method === 'PUT')![1]!.body as ArrayBuffer;
    const fragment = new URLSearchParams(new URL(link.value).hash.slice(1));
    const plain = await decryptGlb(envelope, fragment.get('pw')!, base64UrlToBytes(fragment.get('k')!));
    const after = parseGlbChunks(plain);
    const before = parseGlbChunks(pkg.bytes);
    const manifest = (after.json.asset as { extras: { realvirtual: { shareBundle: ShareBundleManifest } } }).extras.realvirtual.shareBundle;
    expect(manifest.shareMeta.mode).toBe('commissioning');
    expect(manifest.shareMeta.generator).toMatch(/^realvirtual WEB /);
    // The stamp lives only in the container: same files, same BIN bytes.
    const beforeManifest = (before.json.asset as { extras: { realvirtual: { shareBundle: ShareBundleManifest } } }).extras.realvirtual.shareBundle;
    expect(manifest.files).toEqual(beforeManifest.files);
    expect(after.bytes.subarray(after.restOffset)).toEqual(before.bytes.subarray(before.restOffset));
  });
});
