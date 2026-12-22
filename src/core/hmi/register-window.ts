// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * register-window — the window side of the panel registry (plan-2578 P4,
 * contract ui-surfaces W2/W3/W11, commands-mcp 2).
 *
 * A window that is reachable through `ui.panel.*` registers ONE opener under its
 * fixed `panelId`; this module is a thin layer over `registerPanelOpener`, not a
 * second registry. Its toggle button, its X and its Escape entry in the window
 * stack are views of the commands: they dispatch `ui.panel.toggle` /
 * `ui.panel.close` through `commandRegistry.execute` with the viewer context,
 * exactly like an agent's `web_execute`. A refusal (`closeRefusal`, or a string
 * returned by `setOpen`) closes nothing, and so does a window whose opener is
 * not registered: it answers "unavailable" — a view has no direct path of its
 * own (commands-mcp 2). Store mutation lives only in the openers.
 *
 * Registration is thin and eager (ui-surfaces 10): the opener holds closures over
 * existing stores; the window body stays where it is (lazy where it was lazy).
 * Whoever registers releases the returned function on deactivation and dispose
 * (plugins 4, ui-surfaces 6); a plugin does both through `createWindowLifecycle`.
 */

import { useCallback, useEffect, useSyncExternalStore } from 'react';
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import type { LeftPanelManager } from './left-panel-manager';
import { COMMAND_RELOADING_REASON, commandRegistry, type CommandContext, type ExecuteResult } from './rv-command-registry';
import { showInstruction } from './instruction-store';
import { createStore } from './create-store';
import { mountedPanels, panelOpeners, registerPanelOpener, subscribePanelOpeners, type PanelOpener } from './panel-registry';
import { ensureUiPanelCommandsRegistered } from './ui-panel-commands';
import { useOptionalViewer } from '../../hooks/use-viewer';
import { appRefusalHint, isAppRefusal } from '../rv-app-profile';

/** The window classes of W1 that are reachable through `ui.panel.*` (dialogs are not). */
export type WindowKind = NonNullable<PanelOpener['kind']>;
/** A panel opener that names its window class. */
export type WindowOpener = PanelOpener & { kind: WindowKind };

/** Register a window under its fixed `panelId`; returns the release. */
export function registerWindow(panelId: string, opener: WindowOpener): () => void {
  return registerPanelOpener(panelId, opener);
}

/**
 * A store-backed window — the ONE opener implementation every feature uses
 * (plan-2578 fix 5): the store says what the window shows, the spec says how to
 * open and close it; open state, targeted close and toggle follow from that.
 */
export interface StoreWindowSpec extends Pick<PanelOpener, 'closeRefusal' | 'collapseInsteadOfClose' | 'currentTarget' | 'targetRequired'> {
  kind: WindowKind;
  title: string;
  /** Closed: false/null/undefined; open: true, or the target it shows (context window). */
  shown(): boolean | string | null | undefined;
  subscribe(fn: () => void): () => void;
  /** Open or retarget. A string refuses. */
  open(target: string | undefined, ctx: CommandContext): string | void | Promise<string | void>;
  close(ctx: CommandContext): string | void | Promise<string | void>;
  /** Identity of a target (e.g. a document without its `#page`); default the target itself. */
  targetKey?(target: string): string;
}

export function registerStoreWindow(panelId: string, spec: StoreWindowSpec): () => void {
  const { shown, open, close, targetKey = (t: string) => t, ...rest } = spec;
  const isOpen = (target?: string): boolean => {
    const s = shown();
    return !!s && (target === undefined || s === targetKey(target));
  };
  return registerWindow(panelId, {
    ...rest,
    isOpen,
    setOpen: (on, target, ctx) => {
      if (!on) return isOpen(target) ? close(ctx) : undefined;
      if (target === undefined && spec.targetRequired) return spec.targetRequired;
      return open(target, ctx);
    },
  });
}

/** A window's open flag, for a window whose open state is nothing but that flag. */
export interface WindowFlag { get(): boolean; set(open: boolean): void; subscribe(fn: () => void): () => void }
export function createWindowFlag(): WindowFlag {
  const store = createStore(false);
  return { get: store.getSnapshot, subscribe: store.subscribe, set: (next) => { if (next !== store.getSnapshot()) store.set(() => next); } };
}
/** Register a window whose open state is a {@link WindowFlag}. */
export function registerFlagWindow(panelId: string, kind: WindowKind, title: string, flag: WindowFlag): () => void {
  return registerStoreWindow(panelId, { kind, title, shown: flag.get, subscribe: flag.subscribe, open: () => flag.set(true), close: () => flag.set(false) });
}

/**
 * A plugin's window registrations across its lifecycle (plan-2578 fix 7,
 * plugins 4, ui-surfaces 6) — the one implementation instead of a copy per
 * plugin. `activate()` registers (call it from `init` and `onActivate`; it is
 * idempotent: an earlier registration is released first), `deactivate()`
 * releases (call it from `onDeactivate` and `dispose`). What `register`
 * returns is the release; it closes what the windows opened.
 *
 * Every activation and deactivation starts a new generation: work started
 * under an earlier one (a pending chunk load) checks `isCurrent(generation)`
 * before its first side effect and does nothing when it is obsolete.
 *
 * A plugin that cannot declare `onDeactivate` (its teardown relies on the
 * host's `onModelCleared` fallback, which a present `onDeactivate` replaces),
 * or a feature whose windows live in ANOTHER plugin's UI, follows that
 * plugin's participation with `followPlugin(viewer, id)` instead (plan-2578
 * fix 8 and 11, plugins 4): the host's `plugins-changed` notification
 * deactivates when the plugin stops participating — `user-disabled`,
 * `disabled` (a workspace mode it is not part of, e.g. leaving DES) or
 * `removed` — and activates when it participates again — `user-enabled`,
 * `enabled` (entering its mode again) or `registered` — but only while the
 * viewer reports it installed (when queryable), neither disabled nor user-disabled. It returns the
 * unsubscribe, released with the plugin's (or feature's) teardown.
 */
export interface WindowLifecycle {
  activate(): void;
  deactivate(): void;
  readonly active: boolean;
  readonly generation: number;
  isCurrent(generation: number): boolean;
  followPlugin(viewer: PluginParticipationSource, pluginId: string): () => void;
}
/** What `followPlugin` reads from the viewer: the notification and, when present, the plugin's state. */
export type PluginParticipationSource = Pick<RVViewer, 'on'> & Partial<Pick<RVViewer, 'getPlugin' | 'isPluginDisabled' | 'isPluginUserDisabled'>>;
const PLUGIN_LEAVES: ReadonlySet<string> = new Set(['user-disabled', 'disabled', 'removed']);
const PLUGIN_RETURNS: ReadonlySet<string> = new Set(['user-enabled', 'enabled', 'registered']);
export function createWindowLifecycle(register: () => (() => void) | readonly (() => void)[]): WindowLifecycle {
  let releases: (() => void)[] = [];
  let generation = 0;
  let active = false;
  const deactivate = (): void => {
    generation++;
    active = false;
    const pending = releases;
    releases = [];
    for (const off of pending.reverse()) off();
  };
  const lifecycle: WindowLifecycle = {
    activate() {
      deactivate();
      const r = register();
      releases = typeof r === 'function' ? [r] : [...r];
      active = true;
    },
    deactivate,
    get active() { return active; },
    get generation() { return generation; },
    isCurrent: (g) => active && g === generation,
    followPlugin: (viewer, pluginId) => viewer.on('plugins-changed', ({ kind, id }) => {
      if (id !== pluginId) return;
      if (PLUGIN_LEAVES.has(kind)) {
        if (active) deactivate();
      } else if (PLUGIN_RETURNS.has(kind) && !active
        && (!viewer.getPlugin || !!viewer.getPlugin(pluginId))
        && !viewer.isPluginDisabled?.(pluginId) && !viewer.isPluginUserDisabled?.(pluginId)) {
        lifecycle.activate();
      }
    }),
  };
  return lifecycle;
}

/** Node targets (W3): a node's address and back — never a name or path fallback (node-identity). */
export function nodeTargets(viewer: RVViewer): {
  addressOfNode(node: Object3D | null | undefined): string | undefined;
  addressOf(path: string | null | undefined): string | undefined;
  pathOf(address: string): string | null;
} {
  const reg = () => viewer.registry;
  const addressOfNode = (node: Object3D | null | undefined): string | undefined => (node && reg()?.getAddressForNode(node)) || undefined;
  return {
    addressOfNode,
    addressOf: (path) => addressOfNode(path ? reg()?.getNode(path) : null),
    pathOf: (address) => {
      const r = reg()?.resolveRefInOccurrence('', { address });
      return (r?.status === 'resolved' && reg()?.getPathForNode(r.node)) || null;
    },
  };
}

const WINDOW_COMMANDS = ['ui.panel.toggle', 'ui.panel.close', 'ui.panel.open'] as const;
/**
 * Load the `ui.panel.*` implementation ahead of the first click: a loaded
 * command runs synchronously up to its first await, so a toggle, an X or an
 * Escape of a registered window acts in the same tick as the direct call it
 * replaced. Called when a registered window or its toggle mounts — on demand,
 * never at boot by itself (ui-surfaces 10). Best effort; idempotent.
 */
export function preloadWindowCommands(): void {
  ensureUiPanelCommandsRegistered();
  void commandRegistry.preload(WINDOW_COMMANDS);
}

/**
 * A window view's reference to its registered window (`FloatingPanel` /
 * `LeftPanel` `registeredWindow`): the opener id, the instance target of a
 * context window, and the viewer when the view is rendered outside a viewer
 * provider (default: the provider's, then the registry's attached viewer).
 */
export interface RegisteredWindowRef {
  panelId: string;
  target?: string;
  viewer?: RVViewer | null;
  /** After a successful close through the registry (e.g. give the focus back to the canvas). */
  onClosed?: () => void;
}

/** True while an opener is registered under `panelId`. */
export const isRegisteredWindow = (panelId: string): boolean => panelOpeners.has(panelId);

/**
 * Dispatch `ui.panel.<request>` for a window, from the UI (origin `ui`). The
 * commands register on first use, so a view never depends on the MCP bridge
 * having booted. Resolves with the registry's result; a refusal is `ok: false`
 * and has changed nothing.
 */
export async function requestWindow(
  request: 'open' | 'close' | 'toggle', panelId: string, target?: string, viewer?: RVViewer | null,
): Promise<ExecuteResult> {
  ensureUiPanelCommandsRegistered();
  const run = () => commandRegistry.execute(`ui.panel.${request}`, target === undefined ? { panelId } : { panelId, target },
    { origin: 'ui', ...(viewer ? { viewer } : {}) });
  let r = await run();
  // A user's click is never lost to a race it cannot see (Codex N5): a document
  // or model change while the command loaded answers `stale`, a re-registration
  // "reloading" — dispatch ONCE more against the current context, still
  // through the registry (commands-mcp 2).
  if (!r.ok && (r.kind === 'stale' || r.reason === COMMAND_RELOADING_REASON)) r = await run();
  // A refusal is said, never swallowed (W4/W11): the same toast as other refused edits.
  // A profile refusal with a hint already says so through the registry (the hint replaces this toast).
  if (!r.ok && !(r.kind === 'unavailable' && isAppRefusal(r.reason) && appRefusalHint())) {
    showInstruction({
      id: WINDOW_REFUSED_TOAST_ID, text: r.reason, anchor: { kind: 'edge', edge: 'bottom' },
      style: 'toast', autoClearAfterMs: 6000, source: 'ui.panel',
    });
  }
  return r;
}
/** Instruction id of the refused-window toast (a second refusal replaces it). */
export const WINDOW_REFUSED_TOAST_ID = 'window-request-refused';
export const requestWindowToggle = (panelId: string, target?: string, viewer?: RVViewer | null): Promise<ExecuteResult> =>
  requestWindow('toggle', panelId, target, viewer);
export const requestWindowClose = (panelId: string, target?: string, viewer?: RVViewer | null): Promise<ExecuteResult> =>
  requestWindow('close', panelId, target, viewer);

/**
 * The close of a window view (its X, its Escape entry): always `ui.panel.close`
 * through the registry. There is no direct fallback (commands-mcp 2): a window
 * whose opener is not registered (its plugin is off) answers with an
 * "unavailable" refusal and nothing closes; a test that mounts a body alone
 * registers its opener (tests/helpers/window-commands.ts). `onClosed` runs
 * after a successful close (e.g. give the focus back to the canvas).
 */
export function closeWindow(
  panelId: string, target?: string, viewer?: RVViewer | null, onClosed?: () => void,
): Promise<ExecuteResult> {
  return requestWindowClose(panelId, target, viewer).then((r) => { if (r.ok) onClosed?.(); return r; });
}
/** The toggle of a window view: always `ui.panel.toggle` through the registry (see {@link closeWindow}). */
export const toggleWindow = (panelId: string, target?: string, viewer?: RVViewer | null): Promise<ExecuteResult> =>
  requestWindowToggle(panelId, target, viewer);

/** {@link closeWindow} as a stable callback for an X (`WindowHeader onClose`). */
export function useWindowClose(panelId: string, target?: string): () => void {
  const viewer = useOptionalViewer();
  // A shown window is the demand (ui-surfaces 10): preload even when its opener
  // registers after the view mounted, so the first X is never a cold one.
  useEffect(() => { preloadWindowCommands(); }, []);
  return useCallback(() => { void closeWindow(panelId, target, viewer); }, [panelId, target, viewer]);
}

/** Open state as the toggle shows it: the opener's `isOpen`, else the mounted window. */
export function isWindowOpen(panelId: string, target?: string): boolean {
  const opener = panelOpeners.get(panelId);
  if (opener?.isOpen) return opener.isOpen(target);
  return mountedPanels.get(opener?.currentPanelId?.(target) ?? panelId)?.open ?? false;
}

export interface WindowToggle {
  open: boolean;
  toggle(): Promise<void>;
  close(): Promise<void>;
  /** Spread on the toggle button: W7 state plus the command dispatch. */
  buttonProps: { 'aria-pressed': boolean; onClick(): void };
}

/**
 * The view of `ui.panel.toggle` / `ui.panel.close` for one window (and, for a
 * context window, one target). Re-renders when the opener registers, leaves, or
 * reports a change through its `subscribe`.
 */
export function useWindowToggle(panelId: string, target?: string): WindowToggle {
  const viewer = useOptionalViewer();
  const subscribe = useCallback((fn: () => void) => {
    // Follow the opener: it may register after the toggle mounts (lazy feature)
    // or be replaced (plugin off/on); its own store is subscribed while it is there.
    let current: PanelOpener | undefined;
    let off: (() => void) | undefined;
    const attach = () => {
      const opener = panelOpeners.get(panelId);
      if (opener === current) return;
      off?.();
      current = opener;
      off = opener?.subscribe?.(fn);
    };
    attach();
    const offList = subscribePanelOpeners(() => { attach(); fn(); });
    return () => { offList(); off?.(); };
  }, [panelId]);
  const open = useSyncExternalStore(subscribe, () => isWindowOpen(panelId, target));
  useEffect(() => { preloadWindowCommands(); }, []);
  const toggle = useCallback(async () => { await requestWindowToggle(panelId, target, viewer); }, [panelId, target, viewer]);
  const close = useCallback(async () => { await requestWindowClose(panelId, target, viewer); }, [panelId, target, viewer]);
  return { open, toggle, close, buttonProps: { 'aria-pressed': open, onClick: () => { void toggle(); } } };
}

/** What a docked window needs beyond its `LeftPanelManager` slot. */
export interface DockedWindowSpec {
  title: string;
  /** Open (the window's own open path: width, side, store flags). A string refuses. */
  open(ctx: CommandContext): string | void | Promise<string | void>;
  /** Close; default `lpm.close(panelId)`. A string refuses. */
  close?(ctx: CommandContext): string | void | Promise<string | void>;
  /** Open state; default the slot (`lpm.isOpen(panelId)`). */
  isOpen?(): boolean;
  /** Change notification; default the slot manager's. Give it when `isOpen` reads another store. */
  subscribe?(fn: () => void): () => void;
  closeRefusal?(): string | undefined;
}

/**
 * Register a docked (`LeftPanel`) window whose slot lives in the
 * `LeftPanelManager` under `panelId` — the common case for the activity-bar and
 * toolbar windows. Returns the release.
 */
export function registerDockedWindow(lpm: LeftPanelManager | null | undefined, panelId: string, spec: DockedWindowSpec): () => void {
  // A viewer stand-in without docked windows (headless, unit tests) has nothing to register.
  if (!lpm) return () => {};
  return registerStoreWindow(panelId, {
    kind: 'docked',
    title: spec.title,
    shown: spec.isOpen ?? (() => lpm.isOpen(panelId)),
    subscribe: spec.subscribe ?? lpm.subscribe,
    ...(spec.closeRefusal ? { closeRefusal: () => spec.closeRefusal!() } : {}),
    open: (_target, ctx) => spec.open(ctx),
    close: (ctx) => (spec.close ? spec.close(ctx) : lpm.close(panelId)),
  });
}
