// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { Group, Object3D } from 'three';
import { ScriptConsentDialog } from '../src/core/hmi/ScriptConsentDialog';
import { ProjectCodeConsentDialog } from '../src/core/hmi/ProjectCodeConsentDialog';
import { requestProjectCodeConsent } from '../src/core/project/rv-project-code-consent';
import { ScriptConsentHost } from '../src/core/hmi/ScriptConsentHost';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { resetBootDocumentOutcomeForTests, setBootDocumentOutcome } from '../src/core/hmi/projects/boot-document-outcome';
import { ScriptConsentList } from '../src/core/hmi/settings/ScriptConsentList';
import {
  _resetCodeConsentForTests, answerCodeConsent, isCodeConsentOpen,
  pendingCodeConsent, requestScriptCodeConsent, scriptConsentOrigins,
} from '../src/core/project/rv-code-consent';
import {
  byteOriginOf, carryByteOrigin, classifyByteOrigin, parserByteOrigin, restoreCodeOrigin, trustedCodeOrigin, type ByteOrigin,
} from '../src/core/engine/rv-script-trust';
import { digestOfBytes } from '../src/core/share/rv-share-trust-store';
import { encodeByteGlb } from './helpers/native-byte-glb';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVScriptHost } from '../src/core/engine/rv-script-host';
import { computeWebComponentNodePath } from '../src/core/engine/rv-web-component-registry';
import { StatsRegistry } from '../src/core/stats/rv-stats-registry';
import { WebComponentPlugin } from '../src/plugins/web-component-plugin';
import { McpBridgePlugin } from '../src/plugins/mcp-bridge-plugin';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { activateContext, deactivateContext } from '../src/core/hmi/ui-context-store';
import appSource from '../src/core/hmi/App.tsx?raw';
import bridgeSource from '../src/plugins/mcp-bridge-plugin.ts?raw';

const ORIGIN = 'https://foreign.test';
const disposers: Array<() => void> = [];
beforeEach(() => { _resetCodeConsentForTests(); });
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  _resetCodeConsentForTests();
  vi.restoreAllMocks();
});

function ask(origin: string | null = ORIGIN, count = 3) {
  let result!: Promise<boolean>;
  act(() => { result = requestScriptCodeConsent(origin, count, {}); });
  return result;
}

describe('script consent UI', () => {
  it.each(['viewer', 'commissioning', 'editor'])('shows an independent dialog in %s mode', async mode => {
    activateContext(`mode:${mode}`);
    disposers.push(() => deactivateContext(`mode:${mode}`));
    render(<ScriptConsentHost />);
    const result = ask();
    expect(await screen.findByRole('dialog', { name: 'Run scripts?' })).toBeTruthy();
    expect(screen.getByText(/This model contains 3 scripts from https:\/\/foreign.test/)).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: `Always for ${ORIGIN}` })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: "Don't run" }));
    expect(await result).toBe(false);
    // The host is outside the App's shell/mode branches, including viewer.
    expect(appSource.indexOf('<ScriptConsentHost />')).toBeGreaterThan(-1);
    expect(appSource.indexOf('<ScriptConsentHost />')).toBeLessThan(appSource.indexOf('{shell ?'));
  });

  it('has no default action, traps Tab, and activates only the focused button with Enter', async () => {
    render(<ScriptConsentDialog />);
    const result = ask();
    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    await userEvent.keyboard('{Enter}');
    expect(isCodeConsentOpen()).toBe(true);
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(screen.getByRole('checkbox'));
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: "Don't run" }));
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Run' }));
    // plan-2578 W4: the dialog's X ("Close" = Don't run) is the last Tab stop of the trap.
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Close' }));
    await userEvent.keyboard('{Tab}');
    expect(document.activeElement).toBe(screen.getByRole('checkbox'));
    await userEvent.keyboard('{Shift>}{Tab}{Tab}{/Shift}{Enter}');
    expect(await result).toBe(true);
    expect(scriptConsentOrigins()).toEqual([]);
  });

  it('Escape means Don\'t run, including when Always is checked', async () => {
    render(<ScriptConsentDialog />);
    const result = ask();
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.keyboard('{Escape}');
    expect(await result).toBe(false);
    expect(scriptConsentOrigins()).toEqual([]);
  });

  it('remembers Always for just that origin, lists its date and removes it', async () => {
    render(<><ScriptConsentDialog /><ScriptConsentList /></>);
    expect(screen.getByText('No explicit origins allowed')).toBeTruthy();
    const result = ask();
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(await result).toBe(true);
    // MUI keeps background content hidden from assistive technology until the
    // dialog's closing transition finishes.
    expect(await screen.findByRole('table', { name: 'Allowed script origins' })).toBeTruthy();
    expect(screen.getByText(ORIGIN)).toBeTruthy();
    expect(screen.getByText(new Date(scriptConsentOrigins()[0].at).toLocaleDateString())).toBeTruthy();
    expect(await ask()).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: `Remove ${ORIGIN}` }));
    expect(screen.getByText('No explicit origins allowed')).toBeTruthy();
    const again = ask();
    expect(isCodeConsentOpen()).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: "Don't run" }));
    expect(await again).toBe(false);
  });

  it('resets the checkbox and focus for the next queued origin', async () => {
    render(<ScriptConsentDialog />);
    const a = ask(), b = ask('https://other.test');
    await userEvent.click(screen.getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: "Don't run" }));
    expect(await a).toBe(false);
    await waitFor(() => expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false));
    expect(screen.getByRole('checkbox', { name: 'Always for https://other.test' })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('dialog'));
    await userEvent.keyboard('{Escape}');
    expect(await b).toBe(false);
  });

  it.each(['Escape', 'Close', "Don't run", 'Allow for this project'])(
    'unknown project uses the existing controls and saves no answer: %s', async action => {
      render(<ProjectCodeConsentDialog />);
      let result!: Promise<boolean>;
      act(() => {
        result = requestProjectCodeConsent({ projectId: 'project:unknown:fixture', projectName: 'Fixture', scriptRef: 'a.js' });
      });
      expect(screen.queryByRole('checkbox')).toBeNull();
      if (action === 'Escape') await userEvent.keyboard('{Escape}');
      else await userEvent.click(screen.getByRole('button', { name: action }));
      expect(await result).toBe(action === 'Allow for this project');
      expect(localStorage.getItem('rv-project-code-consent')).toBeNull();
    });

  it.each(['unknown', 'invalid', 'null', 'file:///a', 'blob:https://origin-a.test/id'])(
    'omits Always for an unreadable remote source %s', async origin => {
      render(<ScriptConsentDialog />);
      const result = ask(origin);
      expect(screen.getByText(/an unknown origin/)).toBeTruthy();
      expect(screen.queryByRole('checkbox')).toBeNull();
      await userEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(await result).toBe(false);
    });

  it('asks about unknown bytes without offering a grant for all unknown origins', async () => {
    render(<ScriptConsentDialog />);
    const result = ask(null);
    expect(screen.getByText(/an unknown origin/)).toBeTruthy();
    expect(screen.queryByRole('checkbox')).toBeNull();
    await userEvent.keyboard('{Escape}');
    expect(await result).toBe(false);
  });

  it('reports only the open state to web_status, with no answer tool', async () => {
    const bridge = new McpBridgePlugin();
    expect(JSON.parse(await bridge.webStatus(0)).consentOpen).toBe(false);
    render(<ScriptConsentDialog />);
    const result = ask();
    const status = JSON.parse(await bridge.webStatus(0));
    expect(status.consentOpen).toBe(true);
    expect(JSON.stringify(status)).not.toContain(ORIGIN);
    expect(bridgeSource).not.toMatch(/answerCodeConsent|answerProjectCodeConsent|setAllowScripts/);
    await userEvent.keyboard('{Escape}');
    expect(await result).toBe(false);
    expect(JSON.parse(await bridge.webStatus(0)).consentOpen).toBe(false);
  });
});

/** Real plugin, registry, signal writer and QuickJS; only the viewer's event surface is a double. */
function pluginWorld(origin: ByteOrigin, allowScripts = true, createHost = () => RVScriptHost.create()) {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  const root = new Group(); root.name = 'Main';
  const registry = new NodeRegistry(), signalStore = new SignalStore();
  const viewer = {
    registry, stats: new StatsRegistry(), currentModelSource: null,
    on(event: string, cb: (data: unknown) => void) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(cb);
      return () => { handlers.get(event)?.delete(cb); };
    },
    emit(event: string, data: unknown) { for (const cb of handlers.get(event) ?? []) cb(data); },
  } as unknown as RVViewer;
  const plugin = new WebComponentPlugin({ allowScripts, createHost, callDeadlineMs: 200 });
  plugin.init(viewer);
  disposers.push(() => plugin.dispose());
  function script(parent: Object3D, name: string) {
    signalStore.register(`Consent.${name}`, `Consent/${name}`, false, 'PLCInputBool');
    const node = new Object3D(); node.name = name;
    node.userData.realvirtual = { WebComponent: {
      Active: true, Code: `function setup(self) { self.signal('Consent.${name}').set(true); return {}; }`,
    } };
    parent.add(node);
    return node;
  }
  const mainScript = script(root, 'MainScript');
  const load = { root, registry, signalStore, byteOrigin: origin } as unknown as LoadResult;
  function start() { act(() => plugin.onModelLoaded(load, viewer)); }
  function placement(name: string, bytesOrigin: ByteOrigin, parent = root) {
    const placed = new Group(); placed.name = name; placed.userData._layoutId = name;
    carryByteOrigin(placed, bytesOrigin);
    script(placed, `${name}Script`);
    parent.add(placed);
    act(() => viewer.emit('layout-content-added' as never, { root: placed } as never));
    return placed;
  }
  return { root, mainScript, plugin, signalStore, load, viewer, start, placement };
}

describe('origin consent before instance creation', () => {
  function mountHost(viewer: RVViewer) {
    return render(<RVViewerProvider value={viewer}><ScriptConsentHost /></RVViewerProvider>);
  }

  const foreign = () => classifyByteOrigin(`${ORIGIN}/cell.glb`);

  it.each(['other viewer', 'no viewer'])('a host with %s cannot show, answer or retain a startup question', async host => {
    const a = pluginWorld(foreign());
    const b = pluginWorld(foreign());
    disposers.push(resetBootDocumentOutcomeForTests);
    setBootDocumentOutcome('pending');
    a.start();
    const question = pendingCodeConsent(a.viewer)!;
    expect(question.kind).toBe('script');
    const viewer = host === 'other viewer' ? b.viewer : null;
    if (viewer) mountHost(viewer);
    else render(<ScriptConsentHost />);
    expect(pendingCodeConsent(viewer)).toBeNull();
    expect(pendingCodeConsent()).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => {
      answerCodeConsent(question.id, true, true, viewer);
      answerCodeConsent(question.id, true, true, a.viewer); // no registered host yet
    });
    expect(pendingCodeConsent(a.viewer)).toBe(question);
    expect(scriptConsentOrigins()).toEqual([]);
    setBootDocumentOutcome('empty');
    await a.plugin.whenWired();
    expect(isCodeConsentOpen()).toBe(false);
    expect(a.plugin.instances).toHaveLength(0);
  });

  it('only the owning viewer can run a startup script with another host already mounted', async () => {
    const a = pluginWorld(foreign());
    const b = pluginWorld(foreign());
    mountHost(b.viewer);
    disposers.push(resetBootDocumentOutcomeForTests);
    setBootDocumentOutcome('pending');
    a.start();
    expect(pendingCodeConsent(b.viewer)).toBeNull();
    expect(pendingCodeConsent(a.viewer)?.kind).toBe('script');
    mountHost(a.viewer);
    setBootDocumentOutcome('restored');
    await screen.findByRole('dialog', { name: 'Run scripts?' });
    expect(screen.getAllByRole('dialog', { hidden: true })).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    await a.plugin.whenWired();
    expect(a.plugin.instances).toHaveLength(1);
    expect(a.signalStore.get('Consent.MainScript')).toBe(true);
    expect(b.plugin.instances).toHaveLength(0);
    expect(b.signalStore.get('Consent.MainScript')).toBe(false);
  });

  it('keeps late placements on the startup question and denies it when only another host remains', async () => {
    const a = pluginWorld(foreign());
    const b = pluginWorld(foreign());
    disposers.push(resetBootDocumentOutcomeForTests);
    setBootDocumentOutcome('pending');
    a.start();
    const id = pendingCodeConsent(a.viewer)!.id;
    const host = mountHost(a.viewer);
    mountHost(b.viewer);
    setBootDocumentOutcome('restored');
    await screen.findByRole('dialog', { name: 'Run scripts?' });
    a.placement('Late', foreign());
    expect(pendingCodeConsent(a.viewer)).toMatchObject({ id, count: 2 });
    expect(pendingCodeConsent(b.viewer)).toBeNull();
    host.unmount();
    await a.plugin.whenWired();
    expect(isCodeConsentOpen()).toBe(false);
    expect(a.plugin.instances).toHaveLength(0);
  });

  it("another viewer's Always cannot answer an already queued startup question", async () => {
    const a = pluginWorld(foreign());
    const b = pluginWorld(foreign());
    mountHost(b.viewer);
    const ordinary = ask();
    disposers.push(resetBootDocumentOutcomeForTests);
    setBootDocumentOutcome('pending');
    a.start();
    act(() => answerCodeConsent(pendingCodeConsent(b.viewer)!.id, true, true, b.viewer));
    expect(await ordinary).toBe(true);
    expect(pendingCodeConsent(a.viewer)).toMatchObject({ kind: 'script', origin: ORIGIN });
    expect(pendingCodeConsent(b.viewer)).toBeNull();
    setBootDocumentOutcome('empty');
    await a.plugin.whenWired();
    expect(a.plugin.instances).toHaveLength(0);
  });

  it('denies an ownerless startup request even with a host and keeps ordinary requests shared', async () => {
    const a = pluginWorld(foreign());
    mountHost(a.viewer);
    expect(await requestScriptCodeConsent(ORIGIN, 1, {}, false, undefined, undefined,
      { owner: null, settled: Promise.resolve() })).toBe(false);
    expect(isCodeConsentOpen()).toBe(false);
    const ordinary = ask();
    expect(pendingCodeConsent(a.viewer)).toBe(pendingCodeConsent(null));
    act(() => answerCodeConsent(pendingCodeConsent()!.id, true));
    expect(await ordinary).toBe(true);
  });

  it.each(['Run', "Don't run"])('queues an unverified loopback document before HMI mount and honours %s', async action => {
    const url = location.origin + '/unlisted/Unverified.glb';
    const buffer = encodeByteGlb({ asset: { version: '2.0' }, nodes: [] });
    const cached = new Blob([buffer]);
    restoreCodeOrigin(cached, { ...classifyByteOrigin(url), digest: (await digestOfBytes(buffer))! }, url);
    const origin = await parserByteOrigin(byteOriginOf(cached), { buffer, recoveredByRefetch: false }, url);
    expect(origin.originClass).toBe('same-origin-http');
    expect(trustedCodeOrigin(origin)).toBe(false);
    const w = pluginWorld(origin, false);
    disposers.push(resetBootDocumentOutcomeForTests);
    setBootDocumentOutcome('pending');
    w.start();
    expect(pendingCodeConsent(w.viewer)).toMatchObject({ kind: 'script', origin: null, count: 1 });
    expect(w.plugin.instances).toHaveLength(0);
    // applyStartModel publishes and mounts synchronously, in this order.
    setBootDocumentOutcome('restored');
    mountHost(w.viewer);
    await screen.findByRole('dialog', { name: 'Run scripts?' });
    expect(screen.queryByRole('checkbox')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: action }));
    await w.plugin.whenWired();
    expect(isCodeConsentOpen()).toBe(false);
    expect(w.plugin.instances).toHaveLength(action === 'Run' ? 1 : 0);
    expect(w.signalStore.get('Consent.MainScript')).toBe(action === 'Run');
  });

  it.each(['missing host', 'cleared model'])('cancels the startup question with a %s', async reason => {
    const w = pluginWorld(classifyByteOrigin(location.origin + '/unknown.glb'), false);
    disposers.push(resetBootDocumentOutcomeForTests);
    setBootDocumentOutcome('pending');
    w.start();
    expect(pendingCodeConsent(w.viewer)?.kind).toBe('script');
    if (reason === 'cleared model') {
      w.plugin.onModelCleared();
      expect(isCodeConsentOpen()).toBe(false);
    }
    setBootDocumentOutcome('empty');
    await w.plugin.whenWired();
    expect(isCodeConsentOpen()).toBe(false);
    expect(w.plugin.instances).toHaveLength(0);
  });

  const ownUrl = `${location.origin}/p/cell.glb`;
  let own: ByteOrigin;
  beforeAll(async () => {
    // The test world builds its script nodes in memory, like edits to a verified document.
    const buffer = encodeByteGlb({ asset: { version: '2.0' }, nodes: [] });
    const digest = await digestOfBytes(buffer);
    if (!digest) throw new Error('Missing fixture digest');
    const cached = new Blob([buffer]);
    restoreCodeOrigin(cached, { ...classifyByteOrigin(ownUrl), digest }, ownUrl);
    own = await parserByteOrigin(byteOriginOf(cached), { buffer, recoveredByRefetch: false }, ownUrl);
    expect(trustedCodeOrigin(own)).toBe(true);
  });

  it('queues the first foreign request while the lazy dialog loads and starts only after Run', async () => {
    render(<ScriptConsentHost />);
    const createHost = vi.fn(() => RVScriptHost.create());
    const w = pluginWorld(foreign(), true, createHost); w.start();
    expect(pendingCodeConsent()).toMatchObject({ kind: 'script', origin: ORIGIN });
    expect(createHost).not.toHaveBeenCalled();
    expect(w.signalStore.get('Consent.MainScript')).toBe(false);
    await screen.findByRole('dialog', { name: 'Run scripts?' });
    expect(createHost).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    await w.plugin.whenWired();
    expect(w.signalStore.get('Consent.MainScript')).toBe(true);
  });

  it('cancels outstanding requests on host unmount and fails closed afterwards', async () => {
    const host = render(<ScriptConsentHost />);
    const result = ask();
    expect(isCodeConsentOpen()).toBe(true);
    host.unmount();
    expect(await result).toBe(false);
    // Let a previously requested dialog import settle after its host is gone.
    await act(async () => { await import('../src/core/hmi/ScriptConsentDialog'); });
    expect(isCodeConsentOpen()).toBe(false);
    expect(await ask()).toBe(false);
    expect(scriptConsentOrigins()).toEqual([]);
  });

  it.each(['same-origin-http', 'local-input'] as const)('runs verified %s bytes without a dialog', async kind => {
    render(<ScriptConsentDialog />);
    const w = pluginWorld(kind === 'local-input' ? classifyByteOrigin(null, true) : own); w.start();
    await w.plugin.whenWired();
    expect(isCodeConsentOpen()).toBe(false);
    expect(w.signalStore.get('Consent.MainScript')).toBe(true);
  });

  it('still asks when only the URL identifies the viewer origin', async () => {
    render(<ScriptConsentDialog />);
    const w = pluginWorld(classifyByteOrigin(ownUrl)); w.start();
    expect(pendingCodeConsent()).toMatchObject({ kind: 'script', count: 1 });
    await userEvent.click(screen.getByRole('button', { name: "Don't run" }));
    await w.plugin.whenWired();
    expect(w.plugin.instances).toHaveLength(0);
    expect(w.signalStore.get('Consent.MainScript')).toBe(false);
  });

  it('keeps local input off until the script preference is enabled', async () => {
    render(<ScriptConsentDialog />);
    const w = pluginWorld(classifyByteOrigin(null, true), false); w.start();
    await w.plugin.whenWired();
    expect(isCodeConsentOpen()).toBe(false);
    expect(w.signalStore.get('Consent.MainScript')).toBe(false);
    await act(async () => { await w.plugin.setAllowScripts(true); });
    await w.plugin.whenWired();
    expect(isCodeConsentOpen()).toBe(false);
    expect(w.signalStore.get('Consent.MainScript')).toBe(true);
  });

  it('does not start foreign bytes under ?scripts until Run, including after Ask again', async () => {
    render(<ScriptConsentDialog />);
    const createHost = vi.fn(() => RVScriptHost.create());
    const w = pluginWorld(foreign(), true, createHost); w.start();
    // This fixture root is unattached, so use the runtime's path convention.
    const nodePath = computeWebComponentNodePath(w.mainScript);
    expect(createHost).not.toHaveBeenCalled();
    expect(w.signalStore.get('Consent.MainScript')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: "Don't run" }));
    await w.plugin.whenWired();
    expect(w.plugin.instances).toHaveLength(0);
    expect(w.plugin.scriptsAllowedFor(nodePath)).toBe(false);
    let enabling!: Promise<void>;
    act(() => { enabling = w.plugin.setAllowScripts(true); });
    expect(isCodeConsentOpen()).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    await enabling;
    expect(w.signalStore.get('Consent.MainScript')).toBe(true);
    expect(w.plugin.instances).toHaveLength(1);
    expect(w.plugin.scriptsAllowedFor(nodePath)).toBe(true);
  });

  it('isolates recursive and delayed placements and aggregates consent by their own origin', async () => {
    render(<ScriptConsentDialog />);
    const w = pluginWorld(own); w.start();
    const first = w.placement('Foreign', foreign());
    w.placement('Nested', foreign(), first);
    w.placement('Other', classifyByteOrigin('https://other.test/part.glb'));
    expect(pendingCodeConsent()).toMatchObject({ origin: ORIGIN, count: 2 });
    await waitFor(() => expect(w.signalStore.get('Consent.MainScript')).toBe(true));
    expect(w.signalStore.get('Consent.ForeignScript')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(pendingCodeConsent()).toMatchObject({ origin: 'https://other.test', count: 1 });
    await userEvent.click(screen.getByRole('button', { name: "Don't run" }));
    await w.plugin.whenWired();
    expect(w.signalStore.get('Consent.ForeignScript')).toBe(true);
    expect(w.signalStore.get('Consent.NestedScript')).toBe(true);
    expect(w.signalStore.get('Consent.OtherScript')).toBe(false);
    w.placement('Delayed', foreign());
    await w.plugin.whenWired();
    expect(isCodeConsentOpen()).toBe(false);
    expect(w.signalStore.get('Consent.DelayedScript')).toBe(true);
  });

  it('keeps same-origin placements under a foreign containing document gated, recursively', async () => {
    render(<ScriptConsentDialog />);
    const w = pluginWorld(foreign()); w.start();
    const first = w.placement('Own', own);
    w.placement('OwnNested', own, first);
    expect(pendingCodeConsent()).toMatchObject({ origin: ORIGIN, count: 3 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(w.plugin.instances).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    await w.plugin.whenWired();
    expect(w.plugin.instances).toHaveLength(3);
    expect(w.signalStore.get('Consent.OwnNestedScript')).toBe(true);
    expect(isCodeConsentOpen()).toBe(false);
  });

  it('an outer origin approval cannot approve a different foreign asset origin in the chain', async () => {
    render(<ScriptConsentDialog />);
    const w = pluginWorld(foreign()); w.start();
    w.placement('Other', classifyByteOrigin('https://other.test/part.glb'));
    expect(pendingCodeConsent()).toMatchObject({ origin: ORIGIN });
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(pendingCodeConsent()).toMatchObject({ origin: 'https://other.test', count: 1 });
    await waitFor(() => expect(w.signalStore.get('Consent.MainScript')).toBe(true));
    expect(w.signalStore.get('Consent.OtherScript')).toBe(false);
    await userEvent.click(screen.getByRole('button', { name: "Don't run" }));
    await w.plugin.whenWired();
    expect(w.plugin.instances).toHaveLength(1);
    expect(w.signalStore.get('Consent.OtherScript')).toBe(false);
  });

  it('checks a placement announced before the main model callback', async () => {
    render(<ScriptConsentDialog />);
    const w = pluginWorld(own);
    w.placement('Early', foreign());
    expect(isCodeConsentOpen()).toBe(false);
    w.start();
    expect(pendingCodeConsent()).toMatchObject({ origin: ORIGIN, count: 1 });
    await userEvent.click(screen.getByRole('button', { name: "Don't run" }));
    await w.plugin.whenWired();
    expect(w.signalStore.get('Consent.MainScript')).toBe(true);
    expect(w.signalStore.get('Consent.EarlyScript')).toBe(false);
  });

  it('asks separately for concurrent and delayed unknown-origin documents in one load', async () => {
    render(<ScriptConsentDialog />);
    const unknown = classifyByteOrigin(null);
    const w = pluginWorld(own); w.start();
    await w.plugin.whenWired();
    w.placement('UnknownA', unknown);
    w.placement('UnknownB', unknown);
    const first = pendingCodeConsent()!;
    expect(first).toMatchObject({ kind: 'script', origin: null, count: 1 });
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(pendingCodeConsent()!.id).not.toBe(first.id);
    expect(pendingCodeConsent()).toMatchObject({ kind: 'script', origin: null, count: 1 });
    await userEvent.click(screen.getByRole('button', { name: "Don't run" }));
    await w.plugin.whenWired();
    expect(w.signalStore.get('Consent.UnknownAScript')).toBe(true);
    expect(w.signalStore.get('Consent.UnknownBScript')).toBe(false);
    w.placement('UnknownLater', unknown);
    expect(pendingCodeConsent()).toMatchObject({ kind: 'script', origin: null, count: 1 });
    await userEvent.click(screen.getByRole('button', { name: "Don't run" }));
    await w.plugin.whenWired();
    expect(w.signalStore.get('Consent.UnknownLaterScript')).toBe(false);
  });

  it('cancels an open request on model clear and never starts it after a stale answer', async () => {
    render(<ScriptConsentDialog />);
    const createHost = vi.fn(() => RVScriptHost.create());
    const w = pluginWorld(foreign(), true, createHost); w.start();
    const stale = pendingCodeConsent()!.id;
    act(() => w.plugin.onModelCleared());
    act(() => answerCodeConsent(stale, true, true));
    await w.plugin.whenWired();
    expect(createHost).not.toHaveBeenCalled();
    expect(w.plugin.instances).toHaveLength(0);
    expect(scriptConsentOrigins()).toEqual([]);
  });

  it('rechecks the load after a delayed host and fails closed with no dialog host', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    render(<ScriptConsentDialog />);
    const createHost = vi.fn(async () => { await gate; return RVScriptHost.create(); });
    const w = pluginWorld(foreign(), true, createHost); w.start();
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    await waitFor(() => expect(createHost).toHaveBeenCalledTimes(1));
    act(() => w.plugin.onModelCleared());
    release();
    await w.plugin.whenWired();
    expect(w.plugin.instances).toHaveLength(0);
    cleanup();
    const other = pluginWorld(foreign()); other.start();
    await other.plugin.whenWired();
    expect(other.plugin.instances).toHaveLength(0);
    expect(isCodeConsentOpen()).toBe(false);
  });
});
