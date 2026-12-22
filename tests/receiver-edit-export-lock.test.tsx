// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2563 F10/F11 — the receiver locks at their enforcement points: the load
 * installs them only for a receiver (E4 authoring workspaces, document lifetime),
 * re-share (X2), the document card (X3), `web_export_usd` (X4) and the honest
 * note in the share dialog.
 */

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { deactivateContext, isContextActive, RECEIVER_CONTEXT } from '../src/core/hmi/ui-context-store';
import { setAppConfig } from '../src/core/rv-app-config';
import { receiverLoadFixture, receiverModes } from './helpers/receiver-lock-fixture';
import {
  clearReceiverRestrictions, getReceiverRestrictions, NO_RECEIVER_RESTRICTIONS, setReceiverRestrictions,
} from '../src/core/share/rv-receiver-restrictions';
import { SHARED_MODEL_EXPORT_REFUSAL, clearSharedGlb } from '../src/core/share/rv-share-store';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureShareCommandsRegistered } from '../src/core/share/share-commands';
import { escalateSharedGlb } from '../src/core/share/rv-share-escalate';
import { buildSharedGlbInfo } from '../src/core/share/rv-share-meta';
import {
  clearActiveDocumentViewFor, getActiveDocumentView, setActiveDocumentView, subscribeActiveDocumentView,
  type ActiveDocumentView,
} from '../src/core/editor/active-document-view';
import { McpExportTools } from '../src/plugins/mcp-bridge/rv-mcp-export-tools';
import { ShareDialog, SHARE_NO_COPY_PROTECTION, shareLockNote } from '../src/core/share/ShareDialog';
import { deferred } from './helpers/start-layout-apply-fixture';
import type { RVViewer } from '../src/core/rv-viewer';
import { configureShareApi } from '../src/core/share/rv-share-session';
import { ShareBackendStub } from './helpers/rv-share-backend-stub';

let restoreApi: (() => void) | undefined;
beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['share.modeLock']); setAppConfig({}); });
afterEach(() => {
  cleanup(); restoreApi?.(); restoreApi = undefined; vi.unstubAllGlobals(); setAppConfig({}); clearSharedGlb();
  deactivateContext(RECEIVER_CONTEXT); clearReceiverRestrictions(); localStorage.removeItem('rv-active-mode');
});

const shared = { provenance: { trusted: false, source: 'share' } } as const;
const locked = (extra: Record<string, unknown> = {}) => ({ SceneSettings: { ShareEditLocked: true, ShareExportLocked: true, ...extra } });

it.each(['share', 'share-encrypted', 'own-url'] as const)('scopes receiver presentation to an unlocked %s open', async source => {
  const { controller } = receiverLoadFixture();
  await controller._loadModelTrusted('share.glb', { provenance: { source, trusted: source === 'share-encrypted' } });
  expect(getReceiverRestrictions()).toBe(NO_RECEIVER_RESTRICTIONS);
  expect(isContextActive(RECEIVER_CONTEXT)).toBe(true);
  await controller._loadModelTrusted('reload.glb', { preserveDocumentOpen: true });
  expect(isContextActive(RECEIVER_CONTEXT)).toBe(true);
  await controller._loadModelTrusted('local.glb');
  expect(isContextActive(RECEIVER_CONTEXT)).toBe(false);
});

it('installs both locks for a share receiver and closes the authoring workspaces (E4)', async () => {
  const h = receiverLoadFixture(); h.modes.setMode('planner');
  h.result.root.userData.realvirtual = locked();
  await h.controller._loadModelTrusted('share.glb', shared);
  expect(getReceiverRestrictions()).toEqual({ edit: true, export: true });
  expect(h.modes.activeMode).toBe('viewer');
  expect([h.modes.isAllowed('planner'), h.modes.isAllowed('editor'), h.modes.isAllowed('commissioning')]).toEqual([false, false, true]);
  expect(await h.modes.setModeAsync('editor')).toBe(false);
  expect(h.modes.refusalReason('planner')).toContain('locked shared model');
});

it('keeps them across an internal reload and releases them with the next document open', async () => {
  const h = receiverLoadFixture(); h.result.root.userData.realvirtual = locked();
  await h.controller._loadModelTrusted('share.glb', shared);
  h.controller.beginDocumentOpen(true);
  expect(getReceiverRestrictions()).toEqual({ edit: true, export: true });
  h.controller.beginDocumentOpen();
  expect(getReceiverRestrictions()).toBe(NO_RECEIVER_RESTRICTIONS);
  expect(h.modes.isAllowed('editor')).toBe(true);
});

it('never restricts the author: a local open, or a receiver with the gate closed', async () => {
  const h = receiverLoadFixture(); h.result.root.userData.realvirtual = locked();
  await h.controller._loadModelTrusted('local.glb');
  expect(getReceiverRestrictions()).toBe(NO_RECEIVER_RESTRICTIONS);
  expect(h.modes.isAllowed('editor')).toBe(true);
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  await h.controller._loadModelTrusted('share.glb', shared);
  expect(getReceiverRestrictions()).toBe(NO_RECEIVER_RESTRICTIONS);
});

it('restricts a hosted delivery receiver, not a locally linked project', async () => {
  const h = receiverLoadFixture(); h.result.root.userData.realvirtual = locked();
  setAppConfig({ hostedDeploy: true });
  const openId = h.controller.beginDocumentOpen();
  await h.controller._loadModelTrusted('delivered.glb', { openContext: { openId, receiver: { deliveredByDeployment: true } } });
  expect(isContextActive(RECEIVER_CONTEXT)).toBe(false);
  expect(getReceiverRestrictions()).toEqual({ edit: true, export: true });
  await h.controller._loadModelTrusted('linked-customer.glb');
  expect(getReceiverRestrictions()).toBe(NO_RECEIVER_RESTRICTIONS);
});

it('never enters Planner when edit-locked: a link/model lock naming it falls through to the next source', async () => {
  const h = receiverLoadFixture(); h.modes.setMode('editor');
  h.result.root.userData.realvirtual = locked({ ShareLockMode: 'planner' });
  await h.controller._loadModelTrusted('share.glb', { ...shared, receiver: { linkMode: 'planner', demoViewer: true } });
  expect([h.modes.activeMode, h.modes.lockSource]).toEqual(['viewer', 'demo']);
  expect([h.modes.isAllowed('planner'), h.modes.isAllowed('editor')]).toEqual([false, false]);
});

it('keeps only a persistent deployment lock on an authoring mode', async () => {
  const modes = receiverModes(); modes.beginDocument(1);
  modes.lock('planner', { source: 'deployment' });
  expect(await modes.lockAuthoring(1, ['editor', 'planner'])).toBe(true);
  expect([modes.activeMode, modes.isAllowed('planner'), modes.isAllowed('editor')]).toEqual(['planner', true, false]);
});

it('locks everything while a receiver model loads, then settles to its own settings', async () => {
  const h = receiverLoadFixture(); const finish = deferred<typeof h.result>();
  h.viewer._loadModelInner.mockImplementation(async (_url, _options, ticket) => {
    ticket.generation = ++h.viewer._loadGeneration;
    return finish.promise;
  });
  h.result.root.userData.realvirtual = { SceneSettings: { ShareExportLocked: true } };
  const load = h.controller._loadModelTrusted('share.glb', shared);
  await Promise.resolve();
  expect(getReceiverRestrictions()).toEqual({ edit: true, export: true });
  finish.resolve(h.result); await load;
  expect(getReceiverRestrictions()).toEqual({ edit: false, export: true });
});

it('never relaxes within the open: an internal reload without provenance or an edited switch keeps the lock', async () => {
  const h = receiverLoadFixture(); h.result.root.userData.realvirtual = { SceneSettings: { ShareExportLocked: true } };
  await h.controller._loadModelTrusted('share.glb', shared);
  h.result.root.userData.realvirtual = { SceneSettings: { ShareExportLocked: false } };
  await h.controller._loadModelTrusted('reload.glb', { preserveDocumentOpen: true });
  expect(getReceiverRestrictions()).toEqual({ edit: false, export: true });
});

it('keeps the locks across reloadModel() of a receiver model (cross-review 1)', async () => {
  const h = receiverLoadFixture(); h.result.root.userData.realvirtual = locked();
  const viewer = h.viewer as unknown as Record<string, unknown>;
  viewer.loadModel = (url: string, options: Parameters<RVViewer['loadModel']>[1]) => h.controller._loadModelTrusted(url, options);
  await h.controller._loadModelTrusted('share.glb', shared);
  viewer._currentModelUrl = 'share.glb';
  await h.controller.reloadModel();
  expect(getReceiverRestrictions()).toEqual({ edit: true, export: true });
});

it('stays fully locked when a failed receiver load is retried without provenance (cross-review 3)', async () => {
  const h = receiverLoadFixture();
  h.viewer._loadModelInner.mockImplementationOnce(async () => { throw new Error('bad bytes'); });
  await expect(h.controller._loadModelTrusted('share.glb', shared)).rejects.toThrow('bad bytes');
  expect(getReceiverRestrictions()).toEqual({ edit: true, export: true });
  await h.controller._loadModelTrusted('retry.glb', { preserveDocumentOpen: true });
  expect(getReceiverRestrictions()).toEqual({ edit: true, export: true });
});

it('leaves Planner through the next permitted workspace, and fails the load when none takes (cross-review 2)', async () => {
  const h = receiverLoadFixture(); h.modes.setMode('planner');
  h.result.root.userData.realvirtual = locked();
  h.modes.registerEnterGuard('viewer', () => false);
  await h.controller._loadModelTrusted('share.glb', shared);
  expect(h.modes.activeMode).toBe('hmi');
  const g = receiverLoadFixture(); g.modes.setMode('planner');
  g.result.root.userData.realvirtual = locked();
  for (const id of ['viewer', 'hmi', 'commissioning', 'des']) g.modes.registerEnterGuard(id, () => false);
  await expect(g.controller._loadModelTrusted('share.glb', shared)).rejects.toThrow('could not leave the editor or planner');
  expect(g.modes.activeMode).toBe('planner');
});

it('binds the authoring lock to its document generation', async () => {
  const modes = receiverModes(); modes.beginDocument(1); modes.setMode('hmi');
  expect(modes.lockAuthoring(0, ['editor'])).toBe(false);
  expect(await modes.lockAuthoring(1, ['editor', 'planner'])).toBe(true);
  expect(modes.isAllowed('editor')).toBe(false);
  modes.beginDocument(2);
  expect(modes.isAllowed('editor')).toBe(true);
});

it('refuses re-sharing and opening the share in the app under the export lock (X2)', async () => {
  const registry = new CommandRegistry(); ensureShareCommandsRegistered(registry);
  const viewer = { modes: { activeMode: 'viewer' } } as unknown as RVViewer;
  setReceiverRestrictions({ edit: false, export: true });
  for (const origin of ['ui', 'mcp'] as const) {
    expect(await registry.execute('share.open', {}, { origin, viewer })).toMatchObject({ ok: false, reason: SHARED_MODEL_EXPORT_REFUSAL });
  }
  const info = { ...buildSharedGlbInfo({ url: 'https://files.example.test/cell.glb', userData: { rv_share: { v: 1, name: 'Cell', author: 'Author' } } }),
    tier: 'test-only-other-tier' };
  await expect(escalateSharedGlb(info)).rejects.toThrow(SHARED_MODEL_EXPORT_REFUSAL);
});

it('drops save as, copy, export and share from the document card and refreshes on change (X3)', () => {
  const view = {
    sourceMode: 'viewer', saveVerb: 'save',
    actions: {
      save: async () => ({ status: 'saved' }), share: () => {}, exportGlb: { run: async () => {} },
      exports: [{ id: 'usd' }], menu: [{ id: 'save-as' }, { id: 'export-glb' }, { id: 'rename' }],
    },
  } as unknown as ActiveDocumentView;
  const listener = vi.fn(); const off = subscribeActiveDocumentView(listener);
  setActiveDocumentView(view); listener.mockClear();
  expect(getActiveDocumentView()?.actions.share).toBeDefined();
  setReceiverRestrictions({ edit: false, export: true });
  expect(listener).toHaveBeenCalled();
  const filtered = getActiveDocumentView()!;
  expect(filtered).toMatchObject({ saveVerb: 'blocked', saveReason: SHARED_MODEL_EXPORT_REFUSAL });
  expect([filtered.actions.share, filtered.actions.exportGlb, filtered.actions.exports]).toEqual([undefined, undefined, []]);
  expect(filtered.actions.menu?.map(v => v.id)).toEqual(['rename']);
  off(); clearActiveDocumentViewFor('viewer');
});

it('refuses web_export_usd in every mode under the export lock (X4)', async () => {
  setReceiverRestrictions({ edit: false, export: true });
  const tools = new McpExportTools(() => undefined);
  for (const mode of [undefined, 'overlay', 'animated']) {
    expect(JSON.parse(await tools.webExportUsd(mode, 'x', 30, 5))).toEqual({ error: SHARED_MODEL_EXPORT_REFUSAL });
  }
});

it('says honestly in the share dialog that the locks are no copy protection', () => {
  const stub = new ShareBackendStub({ altchaTestMode: true });
  restoreApi = configureShareApi({ baseUrl: stub.apiBase, fetchImpl: vi.fn(stub.fetch) });
  const { rerender } = render(<ShareDialog open onClose={() => {}} getBytes={() => new ArrayBuffer(0)}
    modelLocks={{ edit: true, export: false }} />);
  expect(screen.getByTestId('share-lock-note').textContent).toBe(shareLockNote({ edit: true, export: false }));
  rerender(<ShareDialog open onClose={() => {}} getBytes={() => new ArrayBuffer(0)} modelLocks={{ edit: false, export: false }} />);
  expect(screen.queryByTestId('share-lock-note')).toBeNull();
  // One sentence per combination, always with the no-copy-protection statement.
  expect(shareLockNote({ edit: false, export: false })).toBeNull();
  expect(shareLockNote({ edit: true, export: false })).toContain('can save an unchanged copy');
  expect(shareLockNote({ edit: false, export: true })).toContain('can change it during their session');
  expect(shareLockNote({ edit: true, export: true })).toContain('cannot change, save, export or share');
  for (const locks of [{ edit: true, export: false }, { edit: false, export: true }, { edit: true, export: true }]) {
    expect(shareLockNote(locks)).toContain(SHARE_NO_COPY_PROTECTION);
  }
});
