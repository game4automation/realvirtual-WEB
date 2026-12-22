// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.7 (Phase 4) — `registerWindow` / `useWindowToggle` / `ui.panel.toggle`.
 *
 * Every window toggle, X and window-stack Escape of a REGISTERED window is a
 * view of `ui.panel.toggle` / `ui.panel.close` dispatched through
 * `commandRegistry.execute` (commands-mcp 2, ui-surfaces W2/W3/W11); a refusal
 * closes nothing. Docked windows and full-screen overlays are listed; a context
 * window closes on the second trigger with the same target, retargets (single)
 * or adds an instance (multi-instance) with another; a window that may not close
 * (ControlWindow, W5) collapses on its toggle and refuses `ui.panel.close`; a
 * plugin switched off and on with an open window and a pending lazy load leaves
 * `ui.panel.list`, returns, and leaves no orphaned window-stack entry.
 */

import { useSyncExternalStore, type ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { panelOpeners, subscribePanelOpeners } from '../src/core/hmi/panel-registry';
import {
  registerDockedWindow, registerWindow, useWindowToggle, type WindowOpener,
} from '../src/core/hmi/register-window';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { LeftPanel } from '../src/core/hmi/LeftPanel';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { ControlWindow } from '../src/core/hmi/ControlWindow';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { _resetWindowStack, stackEntries } from '../src/core/hmi/window-stack';
import { getPanelState } from '../src/core/hmi/floating-panel-store';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import { createCoreViewer, resetModeStorage } from './helpers/core-toggle-viewer';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

vi.mock('../src/hooks/use-mobile-layout', async importOriginal => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));
vi.mock('../src/core/hmi/panel-anchor-store', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/hmi/panel-anchor-store')>(),
  getRecentAnchorPoint: () => null,
}));

const WAIT = { timeout: 15000, interval: 25 };
const releases: (() => void)[] = [];
let lpm: LeftPanelManager;
let viewer: RVViewer;
const ctx = () => ({ viewer, origin: 'mcp' as const });
const run = (id: string, args: Record<string, unknown>) => commandRegistry.execute(id, args, ctx());
async function list() {
  const r = await run('ui.panel.list', {});
  expect(r.ok).toBe(true);
  return (r as { value: { panels: Array<Record<string, unknown>> } }).value.panels;
}

/** A tiny observable flag store for synthetic openers. */
function flag(initial = false) {
  let value = initial;
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (v: boolean) => { value = v; for (const fn of [...listeners]) fn(); },
    subscribe: (fn: () => void) => { listeners.add(fn); return () => { listeners.delete(fn); }; },
  };
}

beforeAll(async () => {
  ensureUiPanelCommandsRegistered(commandRegistry);
  await commandRegistry.preload(['ui.panel.open', 'ui.panel.close', 'ui.panel.toggle', 'ui.panel.list']);
});
beforeEach(() => {
  _resetWindowStack();
  lpm = new LeftPanelManager();
  viewer = { leftPanelManager: lpm, getPlugin: () => undefined } as unknown as RVViewer;
});
afterEach(() => {
  cleanup();
  for (const release of releases.splice(0)) release();
  _resetWindowStack();
  vi.restoreAllMocks();
  localStorage.removeItem('rv-left-panel-active');
});

function wrap(children: ReactNode) {
  return <ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}>{children}</RVViewerProvider></ThemeProvider>;
}

describe('ui.panel.toggle — the command', () => {
  it('is registered next to open/close with the same class and a target', () => {
    const desc = commandRegistry.get('ui.panel.toggle')!;
    expect(desc).toMatchObject({ readOnly: false, toolClass: 'edit', scope: 'none' });
    // The class CONNECT generates from the registry (commands-mcp 7): edit, like ui.panel.open.
    expect(commandClassOf(desc)).toBe('edit');
    expect(commandClassOf(commandRegistry.get('ui.panel.open')!)).toBe('edit');
    expect(desc.argsSchema).toEqual({ panelId: 'string', target: 'string' });
    expect(commandRegistry.get('ui.panel.close')!.argsSchema).toEqual({ panelId: 'string', target: 'string' });
  });

  it('lists docked windows and full-screen overlays with their class and opens / closes them', async () => {
    releases.push(registerDockedWindow(lpm, 'p4-docked', { title: 'Docked', open: () => { lpm.open('p4-docked', 300); } }));
    const overlay = flag();
    releases.push(registerWindow('p4-overlay', {
      kind: 'overlay', title: 'Overlay', isOpen: overlay.get, subscribe: overlay.subscribe,
      setOpen: (open) => { overlay.set(open); },
    }));
    expect(await list()).toEqual(expect.arrayContaining([
      { panelId: 'p4-docked', title: 'Docked', open: false, openable: true, kind: 'docked' },
      { panelId: 'p4-overlay', title: 'Overlay', open: false, openable: true, kind: 'overlay' },
    ]));
    expect(await run('ui.panel.toggle', { panelId: 'p4-docked' })).toMatchObject({ ok: true, value: { open: true } });
    expect(lpm.isOpen('p4-docked')).toBe(true);
    expect(await run('ui.panel.toggle', { panelId: 'p4-overlay' })).toMatchObject({ ok: true, value: { open: true } });
    expect((await list()).filter(p => String(p.panelId).startsWith('p4-')).map(p => p.open)).toEqual([true, true]);
    expect(await run('ui.panel.toggle', { panelId: 'p4-docked' })).toMatchObject({ ok: true, value: { open: false } });
    expect(lpm.isOpen('p4-docked')).toBe(false);
    expect(await run('ui.panel.close', { panelId: 'p4-overlay' })).toMatchObject({ ok: true });
    expect(overlay.get()).toBe(false);
  });

  it('a close refusal answers ui.panel.close and closes nothing; an overlay toggle refuses the same way', async () => {
    const shown = flag(true);
    const setOpen = vi.fn((open: boolean) => { shown.set(open); });
    releases.push(registerWindow('p4-forced', {
      kind: 'overlay', title: 'Forced', isOpen: shown.get, subscribe: shown.subscribe,
      closeRefusal: () => 'Accept the terms first', setOpen,
    }));
    expect(await run('ui.panel.close', { panelId: 'p4-forced' })).toMatchObject({ ok: false, reason: 'Accept the terms first' });
    expect(await run('ui.panel.toggle', { panelId: 'p4-forced' })).toMatchObject({ ok: false, reason: 'Accept the terms first' });
    expect(setOpen).not.toHaveBeenCalled();
    expect(shown.get()).toBe(true);
  });

  it('context windows: the same target closes, another retargets one instance or adds one for a multi-instance window', async () => {
    let current: string | undefined;
    const single = flag();
    releases.push(registerWindow('p4-single', {
      kind: 'context', title: 'Single', subscribe: single.subscribe,
      isOpen: (t) => current !== undefined && (t === undefined || t === current),
      setOpen: (open, t) => { if (open) current = t; else if (t === undefined || t === current) current = undefined; single.set(!!current); },
    }));
    const open = new Set<string>();
    const multi = flag();
    const opener: WindowOpener = {
      kind: 'context', multiInstance: true, title: 'Multi', subscribe: multi.subscribe,
      isOpen: (t) => (t === undefined ? open.size > 0 : open.has(t)),
      instances: () => [...open].map(target => ({ target, panelId: `p4-multi:${target}`, open: true })),
      setOpen: (o, t) => { if (o) open.add(t!); else if (t === undefined) open.clear(); else open.delete(t); multi.set(open.size > 0); },
    };
    releases.push(registerWindow('p4-multi', opener));

    await run('ui.panel.toggle', { panelId: 'p4-single', target: 'a#1' });
    expect(current).toBe('a#1');
    await run('ui.panel.toggle', { panelId: 'p4-single', target: 'b#2' }); // another target: retarget
    expect(current).toBe('b#2');
    await run('ui.panel.toggle', { panelId: 'p4-single', target: 'b#2' }); // same target: close
    expect(current).toBeUndefined();

    await run('ui.panel.toggle', { panelId: 'p4-multi', target: 'a#1' });
    await run('ui.panel.toggle', { panelId: 'p4-multi', target: 'b#2' }); // another target: a second instance
    expect([...open]).toEqual(['a#1', 'b#2']);
    await run('ui.panel.toggle', { panelId: 'p4-multi', target: 'a#1' }); // same target: only that one closes
    expect([...open]).toEqual(['b#2']);
    await run('ui.panel.close', { panelId: 'p4-multi', target: 'b#2' });
    expect(open.size).toBe(0);
  });
});

describe('registered window views dispatch through the registry', () => {
  function DockedHost({ fallback }: { fallback: () => void }) {
    const toggle = useWindowToggle('p4-view');
    const snap = useSyncExternalStore(lpm.subscribe, lpm.getSnapshot);
    return (
      <>
        <button type="button" {...toggle.buttonProps}>Toggle docked</button>
        {snap.activePanel === 'p4-view' && (
          <LeftPanel title="Docked view" registeredWindow={{ panelId: 'p4-view' }} onClose={fallback}>content</LeftPanel>
        )}
      </>
    );
  }

  it('the toggle button and the X of a docked window run ui.panel.toggle / ui.panel.close', async () => {
    releases.push(registerDockedWindow(lpm, 'p4-view', { title: 'Docked view', open: () => { lpm.open('p4-view', 300); } }));
    const fallback = vi.fn();
    const execute = vi.spyOn(commandRegistry, 'execute');
    render(wrap(<DockedHost fallback={fallback} />));
    const toggle = screen.getByRole('button', { name: 'Toggle docked' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(execute).toHaveBeenCalledWith('ui.panel.toggle', { panelId: 'p4-view' }, expect.objectContaining({ origin: 'ui', viewer }));
    await waitFor(() => expect(screen.getByText('Docked view')).toBeTruthy(), WAIT);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    execute.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(execute).toHaveBeenCalledWith('ui.panel.close', { panelId: 'p4-view' }, expect.objectContaining({ origin: 'ui', viewer }));
    await waitFor(() => expect(screen.queryByText('Docked view')).toBeNull(), WAIT);
    expect(fallback).not.toHaveBeenCalled();
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
  });

  it('a refused close of a docked window closes nothing (X)', async () => {
    releases.push(registerDockedWindow(lpm, 'p4-view', {
      title: 'Docked view', open: () => { lpm.open('p4-view', 300); }, closeRefusal: () => 'Stays',
    }));
    const fallback = vi.fn();
    const execute = vi.spyOn(commandRegistry, 'execute');
    act(() => { lpm.open('p4-view', 300); });
    render(wrap(<DockedHost fallback={fallback} />));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith('ui.panel.close', { panelId: 'p4-view' }, expect.anything()), WAIT);
    expect(await execute.mock.results[0].value).toMatchObject({ ok: false, reason: 'Stays' });
    expect(screen.getByText('Docked view')).toBeTruthy();
    expect(lpm.isOpen('p4-view')).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
  });

  function ToolHost({ id }: { id: string }) {
    const { open } = useWindowToggle(id);
    return (
      <FloatingPanel open={open} panelId={id} title="Tool view" registeredWindow={{ panelId: id }} onClose={() => { throw new Error('direct close'); }}>
        <div>tool body</div>
      </FloatingPanel>
    );
  }

  it('Escape of a registered floating window runs ui.panel.close; a refusal closes nothing and keeps its stack entry', async () => {
    const tool = flag(true);
    let refuse = false;
    releases.push(registerWindow('p4-tool', {
      kind: 'tool', title: 'Tool view', isOpen: tool.get, subscribe: tool.subscribe,
      closeRefusal: () => (refuse ? 'Busy' : undefined),
      setOpen: (open) => { tool.set(open); },
    }));
    const execute = vi.spyOn(commandRegistry, 'execute');
    render(wrap(<ToolHost id="p4-tool" />));
    await waitFor(() => expect(screen.getByText('tool body')).toBeTruthy(), WAIT);
    refuse = true;
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(execute).toHaveBeenCalledWith('ui.panel.close', { panelId: 'p4-tool' }, expect.objectContaining({ origin: 'ui' }));
    expect(await execute.mock.results[0].value).toMatchObject({ ok: false, reason: 'Busy' });
    expect(screen.getByText('tool body')).toBeTruthy();
    expect(stackEntries().filter(e => e.kind === 'floating')).toHaveLength(1);
    refuse = false;
    execute.mockClear();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(execute).toHaveBeenCalledWith('ui.panel.close', { panelId: 'p4-tool' }, expect.anything());
    await waitFor(() => expect(screen.queryByText('tool body')).toBeNull(), WAIT);
    expect(stackEntries()).toEqual([]);
  });
});

describe('ControlWindow (W5): the toggle collapses, ui.panel.close is refused', () => {
  it('its collapse button is the window toggle with aria-pressed = expanded', async () => {
    const PANEL = 'p4-control-window';
    releases.push(registerWindow('p4-control', {
      kind: 'context', title: 'Operator', isOpen: () => true, currentPanelId: () => PANEL,
      // The explicit W5 capability (Codex P4-5): only with it does a toggle collapse.
      collapseInsteadOfClose: true,
      closeRefusal: () => 'Operator panels collapse instead of closing',
      setOpen: () => 'not expected',
    }));
    const execute = vi.spyOn(commandRegistry, 'execute');
    render(wrap(
      <ControlWindow title="Operator" panelId={PANEL} registeredWindow={{ panelId: 'p4-control', target: 'cell#panel', viewer }}>
        <div>controls</div>
      </ControlWindow>,
    ));
    const collapse = await screen.findByRole('button', { name: 'Collapse panel' });
    expect(collapse.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    fireEvent.click(collapse);
    expect(execute).toHaveBeenCalledWith('ui.panel.toggle', { panelId: 'p4-control', target: 'cell#panel' }, expect.objectContaining({ origin: 'ui' }));
    await waitFor(() => expect(getPanelState(PANEL).collapsed).toBe(true), WAIT);
    expect(screen.getByRole('button', { name: 'Expand panel' }).getAttribute('aria-pressed')).toBe('false');
    expect(await run('ui.panel.close', { panelId: 'p4-control', target: 'cell#panel' }))
      .toMatchObject({ ok: false, reason: 'Operator panels collapse instead of closing' });
    expect(screen.getByRole('region', { name: 'Operator' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Expand panel' }));
    await waitFor(() => expect(getPanelState(PANEL).collapsed).toBe(false), WAIT);
  });

  it('without collapseInsteadOfClose a refusing tool or context window answers the toggle with its reason and changes nothing', async () => {
    for (const kind of ['tool', 'context'] as const) {
      const id = `p4-refusing-${kind}`;
      const PANEL = `${id}-panel`;
      const setOpen = vi.fn();
      const before = getPanelState(PANEL).collapsed;
      const off = registerWindow(id, {
        kind, title: 'Refusing', isOpen: () => true, currentPanelId: () => PANEL,
        closeRefusal: () => 'Busy', setOpen,
      });
      try {
        expect(await run('ui.panel.toggle', { panelId: id })).toMatchObject({ ok: false, kind: 'refused', reason: 'Busy' });
        expect(await run('ui.panel.close', { panelId: id })).toMatchObject({ ok: false, kind: 'refused', reason: 'Busy' });
        expect(setOpen).not.toHaveBeenCalled();
        expect(getPanelState(PANEL).collapsed).toBe(before);
      } finally { off(); }
    }
  });
});

describe('no direct fallback: a view whose opener is missing changes nothing (commands-mcp 2)', () => {
  it('the X and Escape of a registered floating window without an opener are refused as unavailable', async () => {
    const onClose = vi.fn();
    const execute = vi.spyOn(commandRegistry, 'execute');
    render(wrap(
      <FloatingPanel open panelId="p4-orphan" title="Orphan" registeredWindow={{ panelId: 'p4-orphan' }} onClose={onClose}>
        <div>orphan body</div>
      </FloatingPanel>,
    ));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(execute).toHaveBeenCalledWith('ui.panel.close', { panelId: 'p4-orphan' }, expect.objectContaining({ origin: 'ui' }));
    expect(await execute.mock.results[0].value).toMatchObject({ ok: false, kind: 'unavailable' });
    execute.mockClear();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(execute).toHaveBeenCalledWith('ui.panel.close', { panelId: 'p4-orphan' }, expect.anything());
    expect(await execute.mock.results[0].value).toMatchObject({ ok: false, kind: 'unavailable' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('orphan body')).toBeTruthy();
    // An agent's close of the mounted view is answered the same way, never by the view's onClose.
    expect(await run('ui.panel.close', { panelId: 'p4-orphan' })).toMatchObject({ ok: false, kind: 'unavailable' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('the X of a registered docked window without an opener is refused; onClose never runs', async () => {
    const onClose = vi.fn();
    const execute = vi.spyOn(commandRegistry, 'execute');
    render(wrap(<LeftPanel title="Orphan dock" registeredWindow={{ panelId: 'p4-orphan-dock' }} onClose={onClose}>content</LeftPanel>));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(execute).toHaveBeenCalledWith('ui.panel.close', { panelId: 'p4-orphan-dock' }, expect.anything());
    expect(await execute.mock.results[0].value).toMatchObject({ ok: false });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Orphan dock')).toBeTruthy();
  });

  it('a toggle button of a window without an opener is refused and stays released', async () => {
    function Toggle() {
      const t = useWindowToggle('p4-orphan-toggle');
      return <button type="button" {...t.buttonProps}>Orphan toggle</button>;
    }
    const execute = vi.spyOn(commandRegistry, 'execute');
    render(wrap(<Toggle />));
    fireEvent.click(screen.getByRole('button', { name: 'Orphan toggle' }));
    expect(await execute.mock.results[0].value).toMatchObject({ ok: false });
    expect(screen.getByRole('button', { name: 'Orphan toggle' }).getAttribute('aria-pressed')).toBe('false');
  });
});

/**
 * A real plugin, driven through the viewer's own plugin host (`setPluginUserEnabled`):
 * it registers its window on init / activation and releases it on deactivation /
 * dispose (plugins 4, ui-surfaces 6). Its window body loads lazily; a deactivation
 * makes a pending open obsolete (generation), so nothing shows once it resolves.
 */
class LazyWindowPlugin implements RVViewerPlugin {
  readonly id = 'p4-lazy-plugin';
  readonly shown = flag();
  generation = 0;
  storeListeners = 0;
  private off: (() => void) | null = null;
  constructor(private readonly body: () => Promise<void>) {}
  private register(): void {
    this.off?.();
    this.off = registerWindow('p4-lazy', {
      kind: 'tool', title: 'Lazy', isOpen: this.shown.get,
      subscribe: (fn) => { this.storeListeners++; const off = this.shown.subscribe(fn); return () => { this.storeListeners--; off(); }; },
      setOpen: async (open) => {
        const gen = this.generation;
        if (open) await this.body();
        if (gen !== this.generation) return 'The window plugin was switched off while it loaded';
        this.shown.set(open);
      },
    });
  }
  private release(): void {
    this.generation++;
    this.off?.(); this.off = null;
    this.shown.set(false);
  }
  init(): void { this.register(); }
  onDeactivate(): void { this.release(); }
  onActivate(): void { this.register(); }
  dispose(): void { this.release(); }
}

describe('plugin off / on with an open window and a pending lazy load (plugins 4, ui-surfaces 6)', () => {
  it('a real plugin disable releases opener, subscriptions and stack entry; a stale pending open stays shut after re-enable', async () => {
    resetModeStorage();
    const { viewer: host, internals, modes } = createCoreViewer();
    Object.assign(internals, { listeners: new Map(), _pluginContext: { forPlugin: () => ({}) } });
    let loaded!: () => void;
    let lazyBody = new Promise<void>((resolve) => { loaded = resolve; });
    const plugin = new LazyWindowPlugin(() => lazyBody);
    host.use(plugin);
    modes.setMode('hmi');
    // The plugin lives in the real host; the commands run against the stand-in viewer (the opener needs none).
    const hostCtx = ctx();
    const hostList = list;

    // The plugin's slot: the window shows only while its opener is registered.
    function PluginSlot() {
      const registered = useSyncExternalStore(subscribePanelOpeners, () => panelOpeners.has('p4-lazy'));
      const { open } = useWindowToggle('p4-lazy');
      return registered ? (
        <FloatingPanel open={open} panelId="p4-lazy" title="Lazy" registeredWindow={{ panelId: 'p4-lazy' }}>
          <div>lazy body</div>
        </FloatingPanel>
      ) : null;
    }
    render(wrap(<PluginSlot />));
    expect((await hostList()).find(p => p.panelId === 'p4-lazy')).toMatchObject({ openable: true, kind: 'tool' });
    expect(plugin.storeListeners).toBeGreaterThan(0);

    // Open while the body still loads, then the user switches the plugin off.
    const pending = commandRegistry.execute('ui.panel.open', { panelId: 'p4-lazy' }, hostCtx);
    act(() => { host.setPluginUserEnabled(plugin.id, false); });
    expect((await hostList()).some(p => p.panelId === 'p4-lazy')).toBe(false);
    expect(plugin.storeListeners).toBe(0); // the toggle's subscription left with the opener
    loaded();
    await act(async () => { expect(await pending).toMatchObject({ ok: false }); }); // obsolete work refuses
    expect(plugin.shown.get()).toBe(false);
    expect(screen.queryByText('lazy body')).toBeNull();
    expect(stackEntries()).toEqual([]);

    // Switched on again: the opener returns, the stale open does NOT show.
    act(() => { host.setPluginUserEnabled(plugin.id, true); });
    expect((await hostList()).find(p => p.panelId === 'p4-lazy')).toMatchObject({ openable: true, kind: 'tool' });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('lazy body')).toBeNull();
    expect(stackEntries()).toEqual([]);

    // Only a new request opens it.
    lazyBody = Promise.resolve();
    expect(await commandRegistry.execute('ui.panel.open', { panelId: 'p4-lazy' }, hostCtx)).toMatchObject({ ok: true });
    await waitFor(() => expect(screen.getByText('lazy body')).toBeTruthy(), WAIT);
    expect(stackEntries().filter(e => e.kind === 'floating')).toHaveLength(1);

    // Off again with the window open: window, stack entry and listing go.
    act(() => { host.setPluginUserEnabled(plugin.id, false); });
    await waitFor(() => expect(screen.queryByText('lazy body')).toBeNull(), WAIT);
    expect(stackEntries()).toEqual([]);
    expect((await hostList()).some(p => p.panelId === 'p4-lazy')).toBe(false);
    act(() => { host.setPluginUserEnabled(plugin.id, true); });
    plugin.dispose();
    expect(panelOpeners.has('p4-lazy')).toBe(false);
  });
});
