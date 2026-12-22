// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { setAppConfig } from '../src/core/rv-app-config';
import { receiverLoadFixture } from './helpers/receiver-lock-fixture';
import { applyFixture, deferred } from './helpers/start-layout-apply-fixture';
import { applyWebStartLayout } from '../src/core/engine/rv-web-start-layout-apply';
import { registerPanelOpener } from '../src/core/hmi/panel-registry';
import { useDesktopViewport } from './helpers/compact-viewport';
import type { RVViewer } from '../src/core/rv-viewer';
import { bootSharedGlb } from '../src/core/share/rv-share-boot';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import { setSharedGlbDecryptor } from '../src/core/share/rv-share-decrypt';
import { encryptGlb, randomBytes, FRAGMENT_BYTES } from '../src/core/persistence/rv-crypto-utils';
import { clearSharedGlb, getSharedGlbSnapshot } from '../src/core/share/rv-share-store';
import { LoadAbortedError } from '../src/core/engine/rv-scene-loader';
import { clearProblemsOfCode, getProblems } from '../src/core/hmi/problems-store';
import bootLoadSource from '../src/boot/boot-load-model.ts?raw';
useDesktopViewport();
beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['share.modeLock']); setAppConfig({}); });
afterEach(() => { vi.unstubAllGlobals(); setAppConfig({}); clearSharedGlb(); clearProblemsOfCode('receiver-mode-activation'); localStorage.removeItem('rv-active-mode'); });

it('keeps the restricted URL boot locked after the first real document load', async () => {
  expect(bootLoadSource).toContain("viewer.modes.lock('viewer', { source: 'restricted' })");
  const h = receiverLoadFixture(); h.modes.lock('viewer', { source: 'restricted' });
  h.result.root.userData.realvirtual = { SceneSettings: { ShareLockMode: 'commissioning' } };
  await h.controller._loadModelTrusted('student.glb');
  expect([h.modes.activeMode, h.modes.lockSource]).toEqual(['viewer', 'restricted']);
  expect(await h.modes.setModeAsync('planner')).toBe(false);
});

it('never reapplies a deployment lock, including an editor lock, on model loads', async () => {
  const h = receiverLoadFixture(); h.modes.setMode('editor');
  expect(await h.modes.lock('editor', { source: 'deployment' })).toBe(true);
  const lock = vi.spyOn(h.modes, 'lock');
  await h.controller._loadModelTrusted('deployment.glb');
  expect(lock).not.toHaveBeenCalled();
  expect([h.modes.activeMode, h.modes.lockSource]).toEqual(['editor', 'deployment']);
});

it.each([false, Promise.resolve(false)])('keeps a loaded model and reports a problem when receiver mode entry fails: %s', async verdict => {
  const h = receiverLoadFixture(); h.modes.setMode('hmi');
  h.result.root.userData.realvirtual = { SceneSettings: { ShareLockMode: 'commissioning' } };
  h.modes.registerEnterGuard('commissioning', () => verdict);
  expect(await h.controller._loadModelTrusted('share.glb', { provenance: { source: 'share', trusted: false } })).toBe(h.result);
  expect([h.modes.activeMode, h.modes.lockedMode]).toEqual(['hmi', null]);
  expect(getProblems()).toContainEqual(expect.objectContaining({ code: 'receiver-mode-activation', severity: 'warning' }));
});

it('ends its loading card when a share fetch is superseded by an ordinary document open', async () => {
  const h = receiverLoadFixture(); const fetched = deferred<Response>();
  const url = 'https://files.example.test/old.glb';
  const pending = bootSharedGlb({
    beginDocumentOpen: () => h.controller.beginDocumentOpen(),
    get documentOpenId() { return h.controller.documentOpenId; },
    loadModel: () => { throw new Error('Superseded bytes must not be loaded'); },
  }, url, { target: Promise.resolve({ url, tier: 'demo' }), fetch: { fetchImpl: () => fetched.promise } });
  expect(getSharedGlbSnapshot().loading).toBe(true);
  h.controller.beginDocumentOpen(); fetched.resolve(new Response(shareGlbBytes()));
  expect(await pending).toEqual({ ok: false, error: 'superseded' });
  expect(getSharedGlbSnapshot()).toMatchObject({ loading: false, info: null, error: null });
});

it('awaits target mode activation before the completed load can apply start panels', async () => {
  const f = applyFixture({ Mode: 'keep', Panels: [{ Kind: 'receiver-test', Open: true }] });
  f.root.userData.realvirtual.SceneSettings = { ShareLockMode: 'commissioning' };
  const h = receiverLoadFixture(f.root); const gate = deferred<boolean>();
  h.modes.registerEnterGuard('commissioning', () => gate.promise);
  const opened: string[] = [];
  const off = registerPanelOpener('receiver-test', { title: 'Test', setOpen() { opened.push(h.modes.activeMode!); } });
  const dispatch = f.context.executeLayoutCommand;
  f.context.executeLayoutCommand = async (id, args, signal) => {
    if (id === 'ui.panel.open') opened.push(h.modes.activeMode!);
    return dispatch(id, args, signal);
  };
  try {
    const load = h.controller._loadModelTrusted('share.glb', { provenance: { trusted: true, source: 'share-encrypted' }, receiver: { demoViewer: true } });
    const layout = load.then(() => applyWebStartLayout({ viewer: f.applyContext, openId: 1 }));
    await vi.waitFor(() => expect(h.modes.lockedMode).toBe('commissioning'));
    expect(opened).toEqual([]);
    gate.resolve(true); await layout;
    expect(opened).toEqual(['commissioning']);
  } finally { off(); }
});

it.each([
  ['hmi', 'planner', 'deployment'],
  [undefined, 'planner', 'share-link'],
  [undefined, 'editor', 'model'],
] as const)('resolves deployment=%s, link=%s after model load', async (deployment, linkMode, source) => {
  const h = receiverLoadFixture(); h.result.root.userData.realvirtual = { SceneSettings: { ShareLockMode: 'commissioning' } };
  if (deployment) h.modes.lock(deployment, { source: 'deployment' });
  await h.controller._loadModelTrusted('share.glb', { provenance: { trusted: false, source: 'share' }, receiver: { linkMode, demoViewer: true } });
  expect(h.modes.lockSource).toBe(source);
});

it('gates model/link locks while retaining the existing demo viewer fallback', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  const h = receiverLoadFixture(); h.result.root.userData.realvirtual = { SceneSettings: { ShareLockMode: 'commissioning' } };
  await h.controller._loadModelTrusted('share.glb', { provenance: { trusted: false, source: 'share' }, receiver: { linkMode: 'planner', demoViewer: true } });
  expect([h.modes.activeMode, h.modes.lockSource]).toEqual(['viewer', 'demo']);
});

it('locks only delivered hosted documents and never the locally opened model', async () => {
  const h = receiverLoadFixture(); h.result.root.userData.realvirtual = { SceneSettings: { ShareLockMode: 'commissioning' } };
  await h.controller._loadModelTrusted('local.glb');
  expect(h.modes.lockedMode).toBeNull();
  setAppConfig({ hostedDeploy: true });
  const openId = h.controller.beginDocumentOpen();
  const options: NonNullable<Parameters<RVViewer['loadModel']>[1]> = { openContext: { openId, receiver: { deliveredByDeployment: true } } };
  await h.controller._loadModelTrusted('delivered.glb', options);
  expect(h.modes.lockSource).toBe('model');
  await h.controller._loadModelTrusted('linked-customer.glb');
  expect(h.modes.lockedMode).toBeNull();
});

it('Thomas 2026-12-14: session trust after decryption preserves the receiver model lock', async () => {
  const h = receiverLoadFixture(); h.result.root.userData.realvirtual = { SceneSettings: { ShareLockMode: 'commissioning' } };
  const plain = shareGlbBytes({}, 256);
  const encrypted = await encryptGlb(plain, 'receiver test', randomBytes(FRAGMENT_BYTES), { iterations: 1000 });
  const restore = setSharedGlbDecryptor(async () => plain);
  const url = 'https://files.example.test/cell.rve.glb';
  const viewer = {
    beginDocumentOpen: () => h.controller.beginDocumentOpen(),
    get documentOpenId() { return h.controller.documentOpenId; },
    loadModel: (address: string, options: Parameters<RVViewer['loadModel']>[1]) => h.controller._loadModelTrusted(address, options),
  };
  try {
    expect(await bootSharedGlb(viewer, url, { target: Promise.resolve({ url, tier: 'demo' }),
      fetch: { fetchImpl: vi.fn(async () => new Response(encrypted)) as typeof fetch } })).toEqual({ ok: true });
    expect(h.viewer._loadModelInner.mock.calls[0][1]).toMatchObject({ data: plain, provenance: { trusted: true, source: 'share-encrypted' } });
    expect([h.modes.activeMode, h.modes.lockSource]).toEqual(['commissioning', 'model']);
    expect(getSharedGlbSnapshot().payload?.bytes).toEqual(encrypted);
  } finally { restore(); }
});

it.each([
  ['plain', 'planner', 'planner', 'share-link'],
  ['plain', 'editor', 'commissioning', 'model'],
  ['plain', 'unknown', 'commissioning', 'model'],
  ['encrypted', 'planner', 'planner', 'share-link'],
  ['encrypted', 'editor', 'commissioning', 'model'],
  ['encrypted', 'unknown', 'commissioning', 'model'],
] as const)('reads the stamped mode before loading a %s share: %s', async (kind, mode, expected, source) => {
  const h = receiverLoadFixture();
  h.result.root.userData.realvirtual = { SceneSettings: { ShareLockMode: 'commissioning' } };
  // Use a nonzero default scene, so no reader can accidentally hard-code scenes[0].
  const plain = shareGlbBytes({ scene: 1, scenes: [{}, { extras: { rv_share: { v: 2, mode } } }] });
  const bytes = kind === 'encrypted'
    ? await encryptGlb(plain, 'receiver test', randomBytes(FRAGMENT_BYTES), { iterations: 1000 }) : plain;
  const restore = setSharedGlbDecryptor(async () => plain);
  const url = 'https://files.example.test/cell.glb';
  const viewer = {
    beginDocumentOpen: () => h.controller.beginDocumentOpen(),
    get documentOpenId() { return h.controller.documentOpenId; },
    loadModel: (address: string, options: Parameters<RVViewer['loadModel']>[1]) => h.controller._loadModelTrusted(address, options),
  };
  try {
    expect(await bootSharedGlb(viewer, url, { target: Promise.resolve({ url, tier: 'demo' }),
      fetch: { fetchImpl: vi.fn(async () => new Response(bytes)) as typeof fetch } })).toEqual({ ok: true });
    expect([h.modes.activeMode, h.modes.lockSource]).toEqual([expected, source]);
    expect(h.viewer._loadModelInner.mock.calls[0][1]).toMatchObject({ receiver: {
      linkMode: source === 'share-link' ? mode : undefined,
    } });
  } finally { restore(); }
});

it('rejects an old completed load before it can install its lock', async () => {
  const h = receiverLoadFixture(); const finish = deferred<typeof h.result>();
  h.viewer._loadModelInner.mockImplementation(async (_url, _options, ticket) => {
    ticket.generation = ++h.viewer._loadGeneration;
    return finish.promise;
  });
  const old = h.controller._loadModelTrusted('old-share.glb', { provenance: { trusted: false, source: 'share' } });
  const verdict = expect(old).rejects.toBeInstanceOf(LoadAbortedError);
  h.controller.beginDocumentOpen(); finish.resolve(h.result);
  await verdict;
  expect(h.modes.lockedMode).toBeNull();
});
