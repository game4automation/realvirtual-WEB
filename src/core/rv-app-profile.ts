// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * App profile layer (plan-2852 D5): a restrictive configuration a project entry hands to the
 * viewer so one document runs as a slim application.
 *
 * Contract:
 *  - **Restricting only.** Every owner can only take things away (hide UI, refuse commands,
 *    refuse component writes, pin the workspace mode). The effective policy is the
 *    intersection of all owners, so adding an owner never relaxes another one.
 *  - **Own owner, own release.** {@link applyAppProfile} returns a release bound to exactly that
 *    registration; releasing twice is a no-op, releasing one owner leaves the others.
 *  - **Independent** of `ViewLockPolicy` and the document edit lock, which stay unchanged.
 *  - Without any layer every query answers "no restriction" (the standard product).
 *
 * The layer holds data and answers queries; it never touches the viewer. The mode pin
 * (`lockMode`) is carried out by the `ModelPluginManager`, which owns the lock handle.
 */

import type { ModeId } from './rv-mode-manager';
import type { RVViewer } from './rv-viewer';
import type { RvOp } from './ops/rv-unified-ops';
import { parseNodeAddress } from './engine/rv-node-id';
import { holdProfileSessionOnly, isSessionOnly } from './rv-session-policy';

/** Per-command argument rule; an unmet rule refuses the call like an unlisted command. */
export interface ArgRule {
  /** `panelId` must be one of these. */
  readonly panelId?: readonly string[];
  /** `socketAddress` must name an AssetSocket node carrying this component. */
  readonly socketHas?: string;
}

/**
 * The note an interactive refusal shows (plan-2852 D19): a command a user triggers in the app but the app
 * does not have. `text` names the action with `{action}`; the link goes to `url`.
 */
export interface AppRefusalHint {
  /** E.g. `'{action} works in realvirtual'`. */
  readonly text: string;
  readonly linkLabel: string;
  readonly url: string;
  /** Action names by command id; without an entry the command's label (the panel's title for `ui.panel.*`). */
  readonly actions?: Readonly<Record<string, string>>;
}

export interface AppProfile {
  /** Pin the workspace to this mode (owner-checked lock, see ModelPluginManager). */
  readonly lockMode?: ModeId;
  /** UI visibility ids that win before every rule, also for entries without a rule. */
  readonly hiddenUi?: readonly string[];
  /** Positive allowlist over the whole command registry; `'ik.*'` allows a family prefix. */
  readonly commands?: {
    readonly allow: readonly string[];
    readonly args?: Readonly<Record<string, ArgRule>>;
    /** Refusal text, identical for every origin (UI, shortcut, project code, MCP, batch, macro). */
    readonly reason: string;
  };
  /**
   * A window the project entry registers (`registerWindow`) that replaces the Welcome/About window: the
   * logo opens it, and so does the automatic first-start opening. Not combinable: another owner with a
   * different window throws like a different `lockMode`.
   */
  readonly startWindow?: { readonly panelId: string };
  /** The note a refused UI or shortcut trigger shows instead of a bare refusal. Not combinable. */
  readonly refusalHint?: AppRefusalHint;
  /**
   * Keep nothing in the browser (plan-2852 P1b A, D29): no draft, autosave, resume, recents, byte cache or
   * browser project, and foreign stored data stays untouched and unoffered. The project's `app.sessionOnly`
   * manifest field decides EARLY (before the first restore); this member mirrors it for the runtime and lets
   * a profile ask for it on its own. Restricting, the union of owners: one owner suffices.
   */
  readonly sessionOnly?: boolean;
  /** The Inspector shows and never edits (restricting, the union of owners). */
  readonly readOnlyInspector?: boolean;
  /** Component types a generic write may touch. */
  readonly editableComponentTypes?: readonly string[];
  /** Commands whose ops may write other component types (e.g. a socket replace). */
  readonly domainWrites?: readonly string[];
}

export interface AppIdentity { readonly projectId: string; readonly documentId: string }
interface Layer { readonly owner: string; readonly profile: AppProfile; readonly identity: AppIdentity }

const layers = new Set<Layer>();
const listeners = new Set<() => void>();
let revision = 0;

/** Snapshot counter: changes on every installation and release (for `useSyncExternalStore`). */
export const appProfileVersion = (): number => revision;
export function subscribeAppProfile(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function changed(): void {
  revision++;
  for (const listener of [...listeners]) {
    try { listener(); } catch (e) { console.error('[rv-app-profile] subscriber failed:', e); }
  }
}

/** True while at least one layer is installed. */
export const hasAppProfile = (): boolean => layers.size > 0;

/**
 * Install a layer. The returned capability releases exactly this registration — also after the
 * owner installed a newer one — and is idempotent. Throws when `lockMode` conflicts with
 * another owner's pinned mode (the caller treats that as a registration failure and rolls back).
 */
export function applyAppProfile(owner: string, profile: AppProfile, identity: AppIdentity): () => void {
  const mode = lockedMode();
  if (mode && profile.lockMode && mode !== profile.lockMode) throw new Error('Conflicting application modes');
  const start = appStartWindow();
  if (start && profile.startWindow && start !== profile.startWindow.panelId) throw new Error('Conflicting application start windows');
  const hint = appRefusalHint();
  if (hint && profile.refusalHint && JSON.stringify(hint) !== JSON.stringify(profile.refusalHint)) {
    throw new Error('Conflicting application refusal hints');
  }
  const layer: Layer = { owner, profile, identity };
  const releaseSession = profile.sessionOnly === true ? holdProfileSessionOnly() : null;
  layers.add(layer);
  changed();
  return () => { if (layers.delete(layer)) { releaseSession?.(); changed(); } };
}

/** The pinned workspace mode, or null. */
export function lockedMode(): ModeId | null {
  for (const { profile } of layers) if (profile.lockMode) return profile.lockMode;
  return null;
}

/** Opens the start window for the automatic first-visit opening; the HMI registers it (no HMI import here). */
export type StartWindowOpener = (panelId: string, viewer: RVViewer) => void | Promise<void>;
let startWindowOpener: StartWindowOpener | null = null;
export function setStartWindowOpener(opener: StartWindowOpener): () => void {
  startWindowOpener = opener;
  return () => { if (startWindowOpener === opener) startWindowOpener = null; };
}
/** Ask the registered opener to show the start window; nothing without one (embed, tests). */
export async function openStartWindow(panelId: string, viewer: RVViewer): Promise<void> {
  await startWindowOpener?.(panelId, viewer);
}

/** The panel id that replaces the Welcome/About window, or null. */
export function appStartWindow(): string | null {
  for (const { profile } of layers) if (profile.startWindow) return profile.startWindow.panelId;
  return null;
}

/** The refusal note of the application, or null. */
export function appRefusalHint(): AppRefusalHint | null {
  for (const { profile } of layers) if (profile.refusalHint) return profile.refusalHint;
  return null;
}

/** True while the page keeps nothing in the browser (manifest `app.sessionOnly` or a profile owner). */
export function appProfileSessionOnly(): boolean {
  return isSessionOnly();
}

/** True when the Inspector must only read (any owner asks for it). */
export function appProfileReadOnlyInspector(): boolean {
  for (const { profile } of layers) if (profile.readOnlyInspector) return true;
  return false;
}

/** True when `reason` is the refusal text of an installed command allowlist (a refusal by the profile). */
export function isAppRefusal(reason: string): boolean {
  for (const { profile } of layers) if (profile.commands?.reason === reason) return true;
  return false;
}

export function isUiHidden(id: string): boolean {
  for (const { profile } of layers) if (profile.hiddenUi?.includes(id)) return true;
  return false;
}

function matches(patterns: readonly string[], id: string): boolean {
  return patterns.some(pattern => id === pattern || (pattern.endsWith('.*') && id.startsWith(pattern.slice(0, -1))));
}

function accepts(rule: ArgRule, args: unknown, viewer?: RVViewer): boolean {
  const input = args as { panelId?: unknown; socketAddress?: unknown } | undefined;
  if (rule.panelId && (typeof input?.panelId !== 'string' || !rule.panelId.includes(input.panelId))) return false;
  if (rule.socketHas) {
    if (typeof input?.socketAddress !== 'string' || !input.socketAddress.includes('#')) return false;
    try {
      const { nodeId, occurrence } = parseNodeAddress(input.socketAddress);
      const node = viewer?.registry?.getNodeByAddress(nodeId, occurrence);
      const rv = node?.userData?.realvirtual;
      const socket = rv?.AssetSocket; // same test as isAssetSocket, without its registry import (startup budget)
      if (!node || socket === null || typeof socket !== 'object' || Array.isArray(socket) || !rv[rule.socketHas]) return false;
    } catch { return false; }
  }
  return true;
}

/**
 * The refusal text for a dispatch, or null when every owner permits it. `probe` asks the
 * argument-free question (preload, enabled without arguments): argument rules are then
 * skipped, because there is no concrete target yet. A concrete dispatch is always strict.
 */
export function commandRefusal(id: string, args: unknown, viewer?: RVViewer, probe = false): string | null {
  for (const { profile: { commands } } of layers) {
    if (!commands) continue;
    const rule = commands.args?.[id];
    if (!matches(commands.allow, id) || (rule && !(probe && args === undefined) && !accepts(rule, args, viewer))) return commands.reason;
  }
  return null;
}

/** Refusal for a write to `type`, unless the running command is a declared domain operation. */
export function componentWriteRefusal(type: string, commandId?: string | null): string | null {
  for (const { profile } of layers) {
    if (!profile.editableComponentTypes || profile.editableComponentTypes.includes(type)) continue;
    if (commandId && profile.domainWrites && matches(profile.domainWrites, commandId)) continue;
    return profile.commands?.reason ?? 'This component is read-only in this application.';
  }
  return null;
}

// ─── Executing command (op context) ───────────────────────────────────

/** Ids of the commands whose `run` is in flight, innermost last. */
const running: string[] = [];

/** Run `fn` as command `id`; ops applied while it runs carry that id. */
export async function withCommandWrites<T>(id: string, fn: () => Promise<T> | T): Promise<T> {
  running.push(id);
  try { return await fn(); } finally { running.splice(running.lastIndexOf(id), 1); }
}

/** Component types an op writes (composites recurse); structure ops write none. */
function opComponentTypes(op: RvOp, out: string[] = []): string[] {
  switch (op.kind) {
    case 'composite': for (const inner of op.ops) opComponentTypes(inner, out); break;
    case 'setField': case 'unsetField': case 'addComponent': case 'removeComponent': out.push(op.componentType); break;
    case 'setRootComponentField': out.push(op.component); break;
    default: break;
  }
  return out;
}

/**
 * Document backstop (plan-2852 D7): the refusal for an op that writes a component type outside
 * the profile, unless a declared domain command is executing. Null when allowed.
 */
export function opComponentWriteRefusal(op: RvOp): string | null {
  if (layers.size === 0) return null;
  const commandId = running.length ? running[running.length - 1] : null;
  for (const type of opComponentTypes(op)) {
    const reason = componentWriteRefusal(type, commandId);
    if (reason !== null) return reason;
  }
  return null;
}

/** @internal Tests only: drop every layer and running marker. */
export function _resetAppProfileForTest(): void {
  layers.clear();
  running.length = 0;
  changed();
}
