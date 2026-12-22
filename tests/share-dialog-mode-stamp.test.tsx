// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ShareDialog } from '../src/core/share/ShareDialog';
import { ShareCurrentModelDialog } from '../src/core/share/ShareCurrentModelDialog';
import { configureShareApi, clearShareDraft, SHARE_EMAIL_KEY } from '../src/core/share/rv-share-session';
import { clearShareConsent } from '../src/core/share/rv-share-consent';
import { MY_SHARES_KEY } from '../src/core/share/rv-share-upload';
import { base64UrlToBytes, decryptGlb, isEncryptedEnvelope } from '../src/core/persistence/rv-crypto-utils';
import { defaultSceneExtras, parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { receiverModes } from './helpers/receiver-lock-fixture';
import type { RVViewer } from '../src/core/rv-viewer';

let restore: (() => void) | undefined;
beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['share.modeLock']); });
afterEach(() => {
  cleanup(); restore?.(); restore = undefined; vi.unstubAllGlobals();
  clearShareDraft(); clearShareConsent();
  localStorage.removeItem(SHARE_EMAIL_KEY); localStorage.removeItem(MY_SHARES_KEY);
  localStorage.removeItem('rv-active-mode');
});

function setup() {
  const stub = new ShareBackendStub({ altchaTestMode: true });
  const fetchImpl = vi.fn(stub.fetch);
  restore = configureShareApi({ baseUrl: stub.apiBase, fetchImpl });
  return fetchImpl;
}

it('offers every receiver workspace when receiver choice is enabled, even outside a receiver workspace', () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['share.modeLock', 'share.receiverChoice']);
  setup();
  render(<ShareDialog open onClose={() => {}} getBytes={() => shareGlbBytes()} activeMode={{ id: 'editor', label: 'Editor' }} />);
  expect((screen.getByRole('radio', { name: /Normal/ }) as HTMLInputElement).checked).toBe(true);
  for (const name of ['Viewer', 'HMI', 'Commissioning', 'DES', 'Planner']) {
    const option = screen.getByRole('radio', { name }) as HTMLInputElement;
    fireEvent.click(option);
    expect(option.checked).toBe(true);
  }
  expect(screen.queryByRole('radio', { name: 'Editor' })).toBeNull();
});

it.each([true, false])('stamps the chosen workspace before encryption (selected=%s)', async selected => {
  const fetchImpl = setup();
  // A fresh Normal share must also remove a workspace stamped by an earlier share.
  const bytes = shareGlbBytes({ scenes: [{ extras: { rv_share: { v: 2, mode: 'hmi' } } }] });
  render(<ShareDialog open onClose={() => {}} getBytes={() => bytes}
    activeMode={{ id: 'commissioning', label: 'Commissioning' }} />);
  const normal = screen.getByRole('radio', { name: 'Normal — model settings decide' }) as HTMLInputElement;
  const workspace = screen.getByRole('radio', { name: 'In this workspace: Commissioning' });
  expect(normal.checked).toBe(true);
  fireEvent.click(workspace);
  if (!selected) fireEvent.click(normal);
  fireEvent.change(screen.getByTestId('share-email'), { target: { value: 'sender@example.org' } });
  fireEvent.click(screen.getByTestId('share-terms'));
  await waitFor(() => expect((screen.getByTestId('share-submit') as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(screen.getByTestId('share-submit'));
  const link = await screen.findByTestId('share-link', undefined, { timeout: 30_000 }) as HTMLInputElement;
  const envelope = fetchImpl.mock.calls.find(([, init]) => init?.method === 'PUT')![1]!.body as ArrayBuffer;
  expect(isEncryptedEnvelope(envelope)).toBe(true);
  const fragment = new URLSearchParams(new URL(link.value).hash.slice(1));
  const plain = await decryptGlb(envelope, fragment.get('pw')!, base64UrlToBytes(fragment.get('k')!));
  const meta = defaultSceneExtras(parseGlbChunks(plain).json)!.rv_share as Record<string, unknown>;
  if (selected) expect(meta.mode).toBe('commissioning');
  else expect(meta).not.toHaveProperty('mode');
});

it.each(['editor', 'unknown'])('never offers a non-receiver workspace: %s', id => {
  setup();
  render(<ShareDialog open onClose={() => {}} getBytes={() => shareGlbBytes()} activeMode={{ id, label: id }} />);
  expect(screen.getAllByRole('radio')).toHaveLength(1);
  expect(screen.queryByRole('radio', { name: /In this workspace:/ })).toBeNull();
});

it('hides the choice behind share.modeLock', () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []); setup();
  render(<ShareDialog open onClose={() => {}} getBytes={() => shareGlbBytes()}
    activeMode={{ id: 'planner', label: 'Layout Planner' }} />);
  expect(screen.queryByRole('radiogroup')).toBeNull();
});

it('uses the registered active label and returns to Normal when the workspace changes', async () => {
  setup();
  const modes = receiverModes();
  modes.register({ id: 'commissioning', label: 'Commissioning' });
  await modes.setMode('commissioning');
  render(<ShareCurrentModelDialog viewer={{ modes } as RVViewer} onClose={() => {}}
    deps={{ document: () => null, loadedFile: () => ({ bytes: shareGlbBytes(), name: 'Cell' }) }} />);
  const workspace = await screen.findByRole('radio', { name: 'In this workspace: Commissioning' });
  fireEvent.click(workspace);
  await act(async () => { await modes.setMode('editor'); });
  expect(screen.queryByRole('radio', { name: /In this workspace:/ })).toBeNull();
  await act(async () => { await modes.setMode('commissioning'); });
  expect((screen.getByRole('radio', { name: 'Normal — model settings decide' }) as HTMLInputElement).checked).toBe(true);
});
