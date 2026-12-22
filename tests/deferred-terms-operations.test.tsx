// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { ExportProviderRegistry, type DocumentExportContext, type DocumentExportProvider } from '../src/core/export/rv-export-provider';
import { _resetConnectStore, getConnectSnapshot } from '../src/core/hmi/connect-state';
import { connectToServer } from '../src/core/hmi/connect-config-ops';
import * as connectOps from '../src/core/hmi/connect-config-ops';
import { downloadSettingsBundle, type RVSettingsBundle } from '../src/core/hmi/rv-settings-bundle';
import { openDocumentAsWorkingScene } from '../src/core/hmi/projects/ProjectsDashboardHost';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { BackupTab } from '../src/core/hmi/settings/ModelTab';
import { ConnectOptionsWindow } from '../src/core/hmi/ConnectOptionsWindow';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { downloadAssetGlb } from '../src/core/editor/rv-asset-library-save';
import { exportProject } from '../src/core/project/rv-project-transport';
import { downloadDataExport } from '../src/core/export/rv-data-download';
import { InterfaceManager } from '../src/interfaces/interface-manager';
import { LibraryStore } from '../src/core/library/library-store';
import { checkAiSetup, registerTerminalClient } from '../src/core/hmi/ai-setup-controller';
import { acceptAiBridgeAccess, hasAiBridgeConsent, probeConnectReachable, revokeAiBridgeConsent } from '../src/core/hmi/ai-consent-store';
import { requestAssetEditorOpen } from '../src/core/editor/rv-open-asset-editor';
import { runOpenInEditor } from '../src/core/hmi/projects/document-open-in-editor-run';
import { SpaceMousePlugin } from '../src/plugins/spacemouse-plugin';
import { joinMultiuserSession, hostMultiuserSession } from '../src/core/hmi/multiuser-actions';
import { loadMultiuserSettings } from '../src/core/hmi/multiuser-settings-store';
import { applyConnectRegisterArrival } from '../src/boot/rv-connect-register-arrival';

const ui = vi.hoisted(() => ({ plugin: null as unknown }));
vi.mock('../src/hooks/use-viewer', () => {
  const viewer = () => ({ currentModelUrl: '/model.glb', getPlugin: () => ui.plugin });
  return { useViewer: viewer, useOptionalViewer: viewer };
});
vi.mock('../src/hooks/use-multiuser', () => ({ useMultiuser: () => ({
  connected: false, status: 'idle', players: [], localName: 'Browser', serverUrl: '',
}) }));

const gate = vi.hoisted(() => ({ decide: vi.fn(), locked: true, wait: vi.fn(() => new Promise<void>(() => {})) }));
vi.mock('../src/core/hmi/usage-gate', async original => ({
  ...await original<typeof import('../src/core/hmi/usage-gate')>(),
  needsTermsForAction: () => gate.locked,
  isUsageLocked: () => gate.locked,
  whenUsageGranted: gate.wait,
  requireTermsForAction: gate.decide,
}));
let clipboardBefore: PropertyDescriptor | undefined;
let settingsBefore: string | null;
beforeEach(() => {
  gate.locked = true; gate.decide.mockReset().mockResolvedValue(false); gate.wait.mockClear();
  clipboardBefore = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  settingsBefore = localStorage.getItem('rv-multiuser-settings');
});
afterEach(() => {
  cleanup(); _resetConnectStore(); vi.restoreAllMocks();
  if (clipboardBefore) Object.defineProperty(navigator, 'clipboard', clipboardBefore);
  else delete (navigator as unknown as Record<string, unknown>).clipboard;
  if (settingsBefore === null) localStorage.removeItem('rv-multiuser-settings');
  else localStorage.setItem('rv-multiuser-settings', settingsBefore);
});

// Deliberately no workspace: refusal must precede even looking up the document,
// resolving bytes, entering the write queue, or changing draft state.
it.each([
  ['save', []], ['saveAs', ['Copy']], ['saveSettingsIntoModel', ['Model']],
  ['createEmpty', ['New']], ['newEmpty', []], ['duplicate', ['doc']],
  ['rename', ['doc', 'Renamed']], ['delete', ['doc']],
  ['discard', []], ['restoreStaleDraft', ['doc']], ['discardStaleDraft', ['doc']],
  ['exportSceneGlb', [{ embedReferences: false }]],
  ['exportSceneGlb', [{ embedReferences: true }]],
] as const)('%s refuses before touching a SceneStore workspace', async (method, args) => {
  const receiver = new Proxy({}, { get() { throw new Error('workspace touched before consent'); } });
  const operation = SceneStore.prototype[method] as (...args: unknown[]) => Promise<unknown>;
  await expect(operation.apply(receiver, [...args])).rejects.toThrow('Terms of use not accepted.');
  expect(gate.decide).toHaveBeenCalledTimes(1);
});

it('all registered provider access paths gate before generating any bytes', async () => {
  const run = vi.fn(async () => ({ bytes: new Uint8Array([1]), fileName: 'x.usd', mime: 'text/plain', stats: {} }));
  const registry = new ExportProviderRegistry();
  const ensure = vi.fn(async () => {});
  registry.declare('unloaded', [{ id: 'later', label: 'Export later', order: 30 }], ensure, () => {});
  registry.register({ id: 'usd', label: 'USD', modes: () => [], run });
  const loaded = registry.list().filter((entry): entry is DocumentExportProvider => !('declared' in entry));
  for (const provider of [registry.get('usd')!, ...loaded]) {
    await expect(provider.run({} as DocumentExportContext, 'flat')).rejects.toThrow('Terms of use not accepted.');
  }
  expect(run).not.toHaveBeenCalled();
  expect(ensure).not.toHaveBeenCalled();
  gate.locked = false;
  await registry.get('usd')!.run({} as DocumentExportContext, 'flat');
  expect(run).toHaveBeenCalledTimes(1);
});

it('Backup download refuses before serializing settings or creating a download', async () => {
  const serialize = vi.fn(() => { throw new Error('serialized before consent'); });
  await downloadSettingsBundle({ toJSON: serialize } as unknown as RVSettingsBundle, 'backup.json');
  expect(gate.decide).toHaveBeenCalled();
  expect(serialize).not.toHaveBeenCalled();
});

it('dashboard editor refusal leaves the scene and pending handoff untouched', async () => {
  const openScene = vi.fn();
  const modes = { activeMode: 'hmi', list: () => [], setMode: vi.fn(), setModeAsync: vi.fn(), requestMode: vi.fn() };
  expect(await openDocumentAsWorkingScene({ modes }, { openScene }, [], 'doc', undefined, 'editor')).toBe(false);
  expect(openScene).not.toHaveBeenCalled();
  expect(modes.setModeAsync).not.toHaveBeenCalled();
  expect(modes.requestMode).not.toHaveBeenCalled();
});

it('dashboard propagates a refused mode switch as cancellation', async () => {
  gate.locked = false;
  const modes = { activeMode: 'hmi', list: () => [], switchMode: vi.fn(() => false), setMode: vi.fn(), requestMode: vi.fn() };
  expect(await openDocumentAsWorkingScene({ modes }, { openScene: vi.fn() }, [], 'doc', undefined, 'editor')).toBe(false);
});

it('CONNECT keeps the old URL and gateway state while consent is pending and after refusal', async () => {
  let answer!: (accepted: boolean) => void;
  gate.decide.mockImplementation(() => new Promise<boolean>(resolve => { answer = resolve; }));
  const before = getConnectSnapshot();
  const fetcher = vi.spyOn(globalThis, 'fetch');
  const connecting = connectToServer({ explicit: true, serverUrl: 'http://proposed:5100' });
  expect(getConnectSnapshot()).toEqual(before);
  answer(false); await connecting;
  expect(getConnectSnapshot()).toEqual(before);
  expect(fetcher).not.toHaveBeenCalled();
});

it('explicit multiuser join refuses without changing the session or the settings', async () => {
  const joinSession = vi.fn();
  const before = localStorage.getItem('rv-multiuser-settings');
  const settings = { ...loadMultiuserSettings(), displayName: 'Visitor', joinCode: 'ROOM01' };
  expect(await joinMultiuserSession({ joinSession } as never, settings)).toBe(false);
  expect(gate.decide).toHaveBeenCalled();
  expect(joinSession).not.toHaveBeenCalled();
  expect(localStorage.getItem('rv-multiuser-settings')).toBe(before);
});

it('Settings > Backup > Export asks before making a download', async () => {
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  render(<BackupTab />);
  fireEvent.click(screen.getByRole('button', { name: 'Export Settings' }));
  await waitFor(() => expect(gate.decide).toHaveBeenCalled());
  expect(click).not.toHaveBeenCalled();
});

it.each(['button', 'enter'])('CONNECT %s leaves the proposed URL unapplied on refusal', async trigger => {
  const before = getConnectSnapshot();
  render(<ConnectOptionsWindow open onClose={vi.fn()} onProfileSwitched={vi.fn()} />);
  const input = screen.getByRole('textbox', { name: 'Server' });
  fireEvent.change(input, { target: { value: 'http://proposed:5100' } });
  if (trigger === 'enter') fireEvent.keyDown(input, { key: 'Enter' });
  else fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
  await waitFor(() => expect(gate.decide).toHaveBeenCalled());
  expect(getConnectSnapshot().serverUrl).toBe(before.serverUrl);
  expect(getConnectSnapshot().state).toBe(before.state);
});

it('Start session refuses before settings or session changes', async () => {
  const hostSession = vi.fn();
  const before = localStorage.getItem('rv-multiuser-settings');
  const settings = { ...loadMultiuserSettings(), displayName: 'Visitor' };
  expect(await hostMultiuserSession({ hostSession } as never, settings, 'connect')).toBe(false);
  await waitFor(() => expect(gate.decide).toHaveBeenCalled());
  expect(localStorage.getItem('rv-multiuser-settings')).toBe(before);
  expect(hostSession).not.toHaveBeenCalled();
});

it('join performs the proposed transaction once after acceptance', async () => {
  gate.decide.mockImplementationOnce(async () => { gate.locked = false; return true; });
  const joinSession = vi.fn();
  const settings = { ...loadMultiuserSettings(), displayName: 'Visitor', joinCode: 'ROOM01' };
  expect(await joinMultiuserSession({ joinSession } as never, settings)).toBe(true);
  expect(joinSession).toHaveBeenCalledTimes(1);
  expect(loadMultiuserSettings().displayName).toBe('Visitor');
});

it('asset exports and downloads refuse before reading the model', async () => {
  const untouched = new Proxy({}, { get() { throw new Error('model touched'); } }) as never;
  await expect(exportAssetGlb(untouched)).rejects.toThrow('Terms of use not accepted.');
  expect(await downloadAssetGlb(untouched, untouched, 'model')).toBe(false);
});

it('project export refuses before reading any folder contents', async () => {
  const dir = new Proxy({}, { get() { throw new Error('folder touched'); } }) as FileSystemDirectoryHandle;
  expect(await exportProject(dir, 'project')).toEqual({ kind: 'error', message: 'Terms of use not accepted.' });
});

it('data downloads invoke no producer after refusal and generate once after acceptance', async () => {
  const generate = vi.fn(() => 'project data');
  expect(await downloadDataExport(generate, 'project.json', 'application/json')).toBe(false);
  expect(generate).not.toHaveBeenCalled();
  gate.locked = false;
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:export');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  expect(await downloadDataExport(generate, 'project.json', 'application/json')).toBe(true);
  expect(generate).toHaveBeenCalledTimes(1);
});

it('explicit industrial interface activation refuses before mutating the manager', async () => {
  const receiver = new Proxy({}, { get() { throw new Error('manager touched'); } });
  await expect(InterfaceManager.prototype.activate.call(receiver as never, 'mqtt', {} as never))
    .rejects.toThrow('Terms of use not accepted.');
});

it('explicit library subscription refuses before promoting or persisting its origin', async () => {
  const receiver = new Proxy({}, { get() { throw new Error('library touched'); } });
  await expect(LibraryStore.prototype.addCatalog.call(receiver as never, 'https://example.com/catalog.json'))
    .rejects.toThrow('Terms of use not accepted.');
});

it('AI status checks and terminal setup refuse before gateway requests', async () => {
  const request = vi.fn();
  expect(await checkAiSetup()).toBeNull();
  expect(await registerTerminalClient('codex', { bridge: null, request })).toMatchObject({ kind: 'failed', message: 'Terms of use not accepted.' });
  expect(request).not.toHaveBeenCalled();
});

it('AI access acknowledgement and the explicit reachability probe refuse without storage or gateway activity', async () => {
  revokeAiBridgeConsent();
  const enable = vi.fn();
  const fetcher = vi.spyOn(globalThis, 'fetch');
  expect(await acceptAiBridgeAccess(enable)).toBe(false);
  expect(hasAiBridgeConsent()).toBe(false);
  expect(enable).not.toHaveBeenCalled();
  expect(await probeConnectReachable()).toBe(false);
  expect(fetcher).not.toHaveBeenCalled();
});

it('asset editor open refuses before resolving grants or publishing a pending asset', async () => {
  const resolve = vi.fn(); const requestMode = vi.fn();
  expect(await requestAssetEditorOpen({ requestMode }, resolve)).toBe(false);
  expect(resolve).not.toHaveBeenCalled(); expect(requestMode).not.toHaveBeenCalled();
});

it('document.openInEditor refuses before the open chain changes any state', async () => {
  const untouched = new Proxy({}, { get() { throw new Error('open chain touched'); } }) as never;
  await expect(runOpenInEditor(untouched, { documentId: 'doc' })).rejects.toThrow('Terms of use not accepted.');
});

it('explicit SpaceMouse Connect refuses before looking up HID or mutating device state', async () => {
  const untouched = new Proxy({}, { get() { throw new Error('device state touched'); } }) as never;
  await SpaceMousePlugin.prototype.connect.call(untouched);
  expect(gate.decide).toHaveBeenCalled();
});

it('registration arrival asks before the passive wait and a refusal preserves the entry URL', async () => {
  const previousUrl = location.href;
  history.replaceState(null, '', '/?connect=register');
  try {
    const viewer = { whenSceneReady: vi.fn(async () => {}) } as never;
    await applyConnectRegisterArrival(viewer, new URLSearchParams(location.search), false);
    expect(gate.decide).toHaveBeenCalled(); expect(gate.wait).not.toHaveBeenCalled();
    expect(location.search).toBe('?connect=register');
  } finally { history.replaceState(null, '', previousUrl); }
});

it.each([
  ['applyConnectConfigOps', [[]]], ['addInterface', [{}]], ['updateInterface', ['id', {}]],
  ['removeInterface', ['id']], ['putMirrors', [[]]], ['putMappings', [[]]],
  ['saveProfile', ['name']], ['updateProfile', ['name', {}]], ['deleteProfile', ['name']], ['activateProfile', ['name']],
  ['fetchCodesys4Source', ['GET', { interfaceId: 'id' }]],
] as const)('explicit CONNECT operation %s refuses without entering a passive transport wait', async (name, args) => {
  const operation = connectOps[name] as (...args: unknown[]) => Promise<unknown>;
  await expect(operation(...args)).rejects.toThrow('Terms of use not accepted.');
  expect(gate.wait).not.toHaveBeenCalled();
});
