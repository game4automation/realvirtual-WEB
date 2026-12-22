// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Keep new startup registration modules data-only (doc-extending-webviewer.md §5b).
// Use import type and impl: () => import(...). Only the registry, release gate and
// listed constants may be value imports. Synchronous key, gesture or stop handlers
// that need eagerImpl belong in a feature with its own loader.

import { commandRefusal, isAppRefusal, withCommandWrites } from '../rv-app-profile';
import { bumpModelEditEpoch, modelEditEpoch } from '../engine/rv-model-edit-epoch';
import { FollowerModeError, FOLLOWER_MODE } from '../engine/rv-follower-flag';
import { ReferenceGuardError } from '../ops/rv-reference-guard';
import { isNativeConsentFailure, canSubmitNativeCommand } from '../project/rv-native-consent-check';
import { discardNativeRequests } from '../project/rv-native-lifecycle-hooks';
// Architecture notes: doc-ui-visibility.md (Eager module reference).

import type { RVViewer } from '../rv-viewer';
import type { McpToolClassName } from '../engine/rv-mcp-tools';
import type { AssetDocument } from '../editor/rv-asset-document';
import type { NativeConsentData } from '../project/rv-native-consent-protocol';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { componentMutationRefusal } from '../rv-view-lock-policy';
import {
  ERR_DOCUMENT_CHANGED,
  ERR_NO_VIEWER,
  isGuardError,
  requireDocument,
  sameDocument,
  type DocumentHandle,
} from '../editor/rv-editor-guard-core';

/**
 * Synchronous answer while an AVAILABLE command's implementation is still
 * loading. Deliberately NOT the descriptor's `unavailableReason`: in the
 * private build that text ("not available in this edition") would be a lie
 * for the first frames after mount (spike finding 1).
 */
export const COMMAND_LOADING_REASON = 'Loading…';
export const COMMAND_RELOADING_REASON = 'The command is being reloaded - try again';

// ─── Types ──────────────────────────────────────────────────────────────

/**
 * Who triggered a dispatch. `signal` is a model component reacting to a PLC
 * signal edge (plan-2319: `SimulationReset`). The origin never changes
 * enablement or validation (commands-mcp 1) — attribution only.
 */
export type CommandOrigin = 'ui' | 'mcp' | 'shortcut' | 'signal';

/** `true`, or the ONE reason (tooltip AND tool result). `details` only reaches the tool result. */
export type CommandEnabled = true | {
  readonly reason: string; readonly details?: Readonly<Record<string, unknown>>;
  /** The call itself is malformed (a missing or mistyped argument); default: `disabled`.
   * A domain rule may explicitly refuse otherwise well-formed arguments before run(). */
  readonly kind?: 'invalid-args' | 'refused' | 'unavailable';
};

/** 'authoring' keeps the editor document gate in editor mode; project bodies capture their writer. */
export type CommandScope = 'editor' | 'authoring' | 'none';

/** Types a command argument may have (parity gate: branch transformations are checked against these). */
export type CommandArgType = 'string' | 'number' | 'boolean' | 'object' | 'string[]' | 'number[]' | 'object[]';

export interface CommandContext {
  readonly commandId?: string;
  /** A3 must never call admitFromEdit for a command loaded from a macro. */
  readonly nativeCodeSource?: 'loaded-macro';
  /** Cooperative cancellation supplied by the caller. */
  readonly signal?: AbortSignal;
  /** Dispatch generation guard, rechecked after every asynchronous join. */
  readonly isCurrent?: () => boolean;
  readonly viewer: RVViewer;
  /** The guarded editor document; null for project bodies and scope 'none'. */
  readonly doc: AssetDocument | null;
  /** Selection snapshot — captured at the EARLIEST step of the call (bridge: call begin). */
  readonly selection: readonly string[];
  readonly mode: string;
  /** R5 editor identity handle, captured together with `selection`; null for project bodies. */
  readonly handle: DocumentHandle | null;
  /**
   * Who triggered the dispatch — set by {@link CommandRegistry.execute}, absent in
   * the synchronous {@link CommandRegistry.enabled} (a rule never depends on it).
   * Only for ATTRIBUTION inside `run()` (a signal write is booked as 'mcp' or
   * 'hmi'); the registry itself stays origin-agnostic.
   */
  readonly origin?: CommandOrigin;
}

export interface CommandImpl<A = unknown, R = unknown> {
  /** Select a lazy body against the captured mode before validation/resolution. */
  forContext?(ctx: CommandContext): Promise<CommandImpl<A, R> | null>;
  /** Visibility (VS Code `when`): false → view hidden, execute → 'invisible'. */
  visible?(ctx: CommandContext): boolean;
  /** THE one availability rule — tooltip AND tool result. Formulated on the ARGS. */
  enabled(ctx: CommandContext, args: A): CommandEnabled;
  /** Pure compatibility adapter for a command's established refusal envelope. It never
   * executes the action; discovery still returns enabled()'s reason and run() is skipped. */
  refusalResult?(ctx: CommandContext, args: A, reason: string): ExecuteResult<R> | undefined;
  run(ctx: CommandContext, args: A): R | Promise<R>;
  /**
   * plan-641 M4 — turn the args into EXPLICIT values against a captured context:
   * every "null = take it from the selection", every default, every trim the
   * implementation would apply silently. A replay of the result must do the
   * same thing whatever is selected then. Pure and synchronous, no side effects.
   * MANDATORY for a command whose descriptor says `macro: true`.
   */
  resolveArgs?(ctx: CommandContext, args: A): A;
  /**
   * Capture effective values only known after run (for example lazy schema defaults).
   * Called by macro recording after a successful run and document settlement, on
   * the implementation that ran, including forContext bodies. `stored` is a deep
   * copy of the resolved row saved before run. Return explicit replay args; throwing preserves
   * the original row and never changes the command's execution outcome.
   */
  recordedArgs?(stored: Record<string, unknown>, value: R): Record<string, unknown>;
}

/** MCP mirror of a 1:1 tool — checked against the decorator by the parity gate. */
export interface CommandMcpMirror {
  readonly tool: string;
  readonly params: readonly { readonly name: string; readonly type: string; readonly required: boolean }[];
}

export interface CommandDescriptor<A = unknown, R = unknown> {
  readonly id: string;
  readonly label: string | ((args: A) => string);
  /** Icon name from a small map (no MUI import in the core). */
  readonly icon?: string;
  /** Full chord for badge and MCP table: 'S>I', 'H', 'Shift+H', 'Ctrl+Z'. */
  readonly shortcut?: string;
  readonly readOnly: boolean;
  /** Domain-specific wording/diagnostics for the shared authored-edit read-only gate. */
  readonly mutationRefusal?: Exclude<CommandEnabled, true>;
  /** Above the 120 s web_execute timeout, execution automatically runs as a job. */
  readonly timeoutMs?: number;
  /** The implementation honours ctx.signal for cooperative cancellation. */
  readonly cancellable?: boolean;
  /** CONNECT class override where the derived command class would be wrong. */
  readonly toolClass?: McpToolClassName;
  /** Capability the connected gateway must announce to classify this command. */
  readonly gatewayCapability?: string;
  readonly destructive?: boolean;
  /** Goes 1:1 into `doc.withTransaction(label)` by the implementation. */
  readonly undoLabel?: string | ((args: A) => string);
  readonly scope: CommandScope;
  /** Eager capability (F20): false in a build without the implementation (community stub). */
  readonly available: boolean;
  /** Is an implementation attached right now? Checked without loading it. */
  readonly availableNow?: () => boolean;
  /** Reason when unavailable / when the loader answers null. */
  readonly unavailableReason: string;
  /** Target button for choreography + afterglow, derived from args. Default: id. */
  readonly buttonKey?: (args: A) => string;
  /** MCP mirror for 1:1-bound tools (parity gate). */
  readonly mcp?: CommandMcpMirror;
  /** Shape of the COMMAND args (name → type); a `null` value means "take it from the context". */
  readonly argsSchema: Readonly<Record<string, CommandArgType>>;
  /** Transient credentials omitted from completion events (recording watches, diagnostics). */
  readonly sensitiveArgs?: readonly string[];
  /** One-time credentials are returned to the caller, never to event/log listeners. */
  readonly sensitiveResult?: boolean;
  /** Lazy implementation. Stub build: resolves null. */
  readonly impl: () => Promise<CommandImpl<A, R> | null>;
  /**
   * An OPEN implementation that is already in memory (planner, sim, runtime
   * commands). Cached at `register()`, so `enabled()` answers without a
   * `preload` and a key/click dispatch runs in the caller's tick — exactly like
   * the direct call it replaces. `impl` must resolve the same object.
   */
  readonly eagerImpl?: CommandImpl<A, R>;
  /**
   * plan-641 — the command changes the DOCUMENT (model), so an MCP call of it is
   * recorded as a macro line. Requires `readOnly: false` and an implementation
   * with `resolveArgs`, and `run()` must resolve only after the change is
   * applied (M8). Runtime / view / selection / history commands never carry it.
   */
  readonly macro?: boolean;
}

/** Result of {@link CommandRegistry.prepare}: the resolved args, or why the command cannot run. */
export type PrepareResult<A = unknown> =
  | { readonly ok: true; readonly args: A; readonly resolved: boolean }
  | { readonly ok: false; readonly reason: string; readonly kind: ExecuteFailureKind; readonly details?: Readonly<Record<string, unknown>> };

/** Early capture of the call's context (bridge: at call begin, before any wait). */
export interface CapturedContext {
  readonly handle: DocumentHandle | null;
  readonly selection: readonly string[];
}

export interface ExecuteOptions {
  /** Observe the exact body about to run, before it can invalidate its registry entry. */
  readonly onRun?: (impl: CommandImpl) => void;
  /** A3 must never call admitFromEdit for a command loaded from a macro. */
  readonly nativeCodeSource?: 'loaded-macro';
  /** Cooperative cancellation forwarded to the command context. */
  readonly signal?: AbortSignal;
  /** Dispatch generation guard, rechecked after every asynchronous join. */
  readonly isCurrent?: () => boolean;
  readonly origin: CommandOrigin;
  readonly buttonKey?: string;
  /** Viewer override; default is the attached viewer, then the active asset context's. */
  readonly viewer?: RVViewer;
  /** Pre-captured handle + selection (bridge path). Absent: captured now (UI click). */
  readonly context?: CapturedContext;
}

export type ExecuteFailureKind = 'disabled' | 'unknown' | 'invisible' | 'unavailable' | 'stale' | 'threw' | 'commercial-feature' | 'consent-required' | 'timeout' | 'aborted' | 'invalid-args' | 'refused';

export type ExecuteResult<R = unknown> =
  | { readonly ok: true; readonly value: R }
  | {
    readonly ok: false;
    readonly reason: string;
    readonly kind: ExecuteFailureKind;
    /** Extra fields for the tool result (e.g. the list of available types); never shown in a tooltip. */
    readonly details?: Readonly<Record<string, unknown>>;
    readonly requestId?: NativeConsentData['requestId'];
    readonly keys?: NativeConsentData['keys'];
    readonly openId?: NativeConsentData['openId'];
  };

export interface ExecutedEvent {
  readonly id: string;
  readonly args: unknown;
  readonly origin: CommandOrigin;
  readonly buttonKey: string;
  readonly result: ExecuteResult;
}

/**
 * A failure that happens INSIDE `run()` after `enabled()` said yes (a
 * verification that did not land, a refused op). Thrown by implementations;
 * `execute` turns it into `{ok:false, kind:'threw' (or its kind), reason, details}`.
 */
export class CommandError extends Error {
  constructor(message: string, readonly details?: Readonly<Record<string, unknown>>, readonly kind?: ExecuteFailureKind) {
    super(message);
    this.name = 'CommandError';
  }
}

// ─── Registry ───────────────────────────────────────────────────────────

type AnyDescriptor = CommandDescriptor<unknown, unknown>;
type AnyImpl = CommandImpl<unknown, unknown>;
type ContextOrRefusal = CommandContext | { readonly refusal: Exclude<CommandEnabled, true>; readonly kind: ExecuteFailureKind };

const commercialPrefixes = new Map<string, string>();
export function registerCommercialPrefix(prefix: string, reason: string): () => void {
  commercialPrefixes.set(prefix, reason);
  return () => { if (commercialPrefixes.get(prefix) === reason) commercialPrefixes.delete(prefix); };
}
const commercialReason = 'experiment manager is a commercial module (realvirtual Commercial)';
registerCommercialPrefix('experiment.', commercialReason);
// plan-2208b B4: checkpoint autosave of a live run (des.checkpoints.set, des.checkpoint.list/.load)
// belongs to the experiment manager since plan-2211 F1. Only unknown ids reach this table, so the
// core des.* commands are unaffected.
registerCommercialPrefix('des.checkpoint', 'live checkpoints are part of the experiment manager, a commercial module (realvirtual Commercial)');
function unknownFailure(id: string): Extract<ExecuteResult, { ok: false }> {
  for (const [prefix, reason] of commercialPrefixes) {
    if (id.startsWith(prefix)) return { ok: false, kind: 'commercial-feature', reason, details: { module: 'des-experiments' } };
  }
  return { ok: false, kind: 'unknown', reason: `Unknown command: ${id}` };
}

export class CommandRegistry {
  private readonly _descs = new Map<string, { desc: AnyDescriptor; gen: number; owner?: string }>();
  /** list() order (plan-2706 D1/D8/D10): one place per id; null = live, else parked for a switched-off owner. */
  private readonly _places = new Map<string, { owner: string; gen: number } | null>();
  private readonly _impls = new Map<string, AnyImpl | null>();
  private readonly _loading = new Map<string, Promise<AnyImpl | null>>();
  private readonly _implGen = new Map<string, number>();
  private readonly _executed = new Set<(e: ExecutedEvent) => void>();
  /** plan-2237: called with the id when a dispatch begins (recording seam). */
  dispatchHook?: ((id: string) => void) | null;
  private readonly _listeners = new Set<() => void>();
  private _gen = 0;
  private _version = 0;
  private _notifyQueued = false;
  private _viewer: RVViewer | undefined;

  /** Default viewer for context building (the bridge and the editor plugin attach it). */
  attachViewer(viewer: RVViewer | undefined): void {
    if (this._viewer && this._viewer !== viewer) discardNativeRequests(this._viewer.documentOpenId);
    this._viewer = viewer;
  }

  /**
   * Register (or replace: last wins, the place stays, D1). `owner` (plan-2706) lets
   * {@link releaseOwner} remove it; plugins pass it through `PluginContext.commands`.
   * The disposer is generation-guarded and drops the id's place.
   */
  register<A, R>(desc: CommandDescriptor<A, R>, opts?: { readonly owner?: string }): () => void {
    const gen = ++this._gen, id = desc.id;
    this._descs.set(id, { desc: desc as unknown as AnyDescriptor, gen, owner: opts?.owner });
    this._places.set(id, null);
    this.invalidateImpl(id, desc.eagerImpl as unknown as CommandImpl<never, unknown>);
    return () => {
      const cur = this._descs.get(id), parked = this._places.get(id);
      if (cur && cur.gen === gen) {
        this._descs.delete(id);
        this._places.delete(id);
        this.invalidateImpl(id);
      } else if (!cur && parked?.gen === gen) this._places.delete(id);
    };
  }

  /**
   * Remove the live registrations of `owner`; returns how many. `park` (user deactivation,
   * D8) keeps each id's place so the next registration takes it back; the final release
   * (removePlugin, dispose, D10) also drops the places this owner parked.
   */
  releaseOwner(owner: string, opts?: { readonly park?: boolean }): number {
    let n = 0;
    for (const [id, e] of [...this._descs]) {
      if (e.owner !== owner) continue;
      this._descs.delete(id);
      if (opts?.park) this._places.set(id, { owner, gen: e.gen });
      else this._places.delete(id);
      this.invalidateImpl(id);
      n++;
    }
    if (!opts?.park) for (const [id, p] of [...this._places]) if (p?.owner === owner) this._places.delete(id);
    return n;
  }

  get(id: string): AnyDescriptor | undefined {
    return this._descs.get(id)?.desc;
  }

  list(): readonly AnyDescriptor[] {
    const out: AnyDescriptor[] = [];
    for (const id of this._places.keys()) {
      const e = this._descs.get(id);
      if (e) out.push(e.desc);
    }
    return out;
  }

  /** The button key a dispatch of `id` with `args` targets. */
  buttonKeyOf(id: string, args: unknown): string {
    const desc = this.get(id);
    try {
      return desc?.buttonKey?.(args) ?? id;
    } catch {
      return id;
    }
  }

  /** The human label of a dispatch (activity pill, button text). */
  labelOf(id: string, args: unknown): string {
    const desc = this.get(id);
    if (!desc) return id;
    if (typeof desc.label === 'string') return desc.label;
    try { return desc.label(args); } catch { return id; }
  }

  /** Load implementations up front so {@link enabled} answers synchronously. */
  async preload(ids: readonly string[], viewer?: RVViewer, args?: unknown): Promise<void> {
    await Promise.all(ids.map(async id => {
      if (this._profileFailure(id, args, viewer, true)) return;
      const impl = await this._loadImpl(id), desc = this.get(id);
      if (this._profileFailure(id, args, viewer, true)) return;
      if (!impl?.forContext || !desc || !this.isAvailable(desc)) return;
      const ctx = this._buildContext(desc, viewer);
      if ('refusal' in ctx) return;
      // Preload is best effort; dispatch returns the structured domain refusal.
      try { await impl.forContext(ctx); this._bump(); } catch { /* retry on dispatch */ }
    }));
  }

  /** Capability and current attachment availability. */
  isAvailable(desc: AnyDescriptor): boolean {
    return desc.available && (desc.availableNow?.() ?? true);
  }

  /** Drop cached and pending implementations; a seed (for `availableNow` descriptors and `register`'s `eagerImpl` only) keeps dispatch synchronous. */
  invalidateImpl(id: string, seed?: AnyImpl | CommandImpl<never, unknown>): void {
    this._implGen.set(id, (this._implGen.get(id) ?? 0) + 1);
    this._loading.delete(id);
    if (seed) this._impls.set(id, seed as AnyImpl);
    else this._impls.delete(id);
    this._bump();
  }

  /**
   * Synchronous availability for views and the bridge preflight. Same order as
   * {@link execute} up to `enabled()`; an implementation that is not loaded yet
   * reports {@link COMMAND_LOADING_REASON} (callers `preload` on mount/activation).
   */
  enabled(id: string, args: unknown, viewer?: RVViewer, context?: CapturedContext): CommandEnabled {
    const blocked = this._profileFailure(id, args, viewer, args === undefined);
    if (blocked) return { reason: blocked.reason, kind: blocked.kind };
    const desc = this.get(id);
    if (!desc) return { reason: `Unknown command: ${id}` };
    if (!this.isAvailable(desc)) return { reason: desc.unavailableReason };
    const ctx = this._buildContext(desc, viewer, context);
    if ('refusal' in ctx) return ctx.refusal;
    if (!this._impls.has(id)) return { reason: COMMAND_LOADING_REASON };
    const impl = this._impls.get(id);
    if (!impl) return { reason: desc.unavailableReason };
    if (impl.visible && !impl.visible(ctx)) return { reason: desc.unavailableReason };
    try {
      return impl.enabled(ctx, args);
    } catch (e) {
      return { reason: e instanceof Error ? e.message : String(e) };
    }
  }

  async execute<R = unknown>(id: string, args: unknown, opts: ExecuteOptions): Promise<ExecuteResult<R>> {
    const result = await this._execute<R>(id, args, opts);
    // A refusal by the application profile of something a PERSON triggered (button, menu, shortcut) says
    // what it is and where it works (plan-2852 D19); mcp, batch, macro and project code get the refusal only.
    if (!result.ok && result.kind === 'unavailable' && (opts.origin === 'ui' || opts.origin === 'shortcut') && isAppRefusal(result.reason)) {
      const label = this.labelOf(id, args);
      void import('../rv-app-refusal-hint').then(m => m.showAppRefusalHint(id, args, label)).catch(() => { /* a note, never a failure */ });
    }
    return result;
  }

  private async _execute<R = unknown>(id: string, args: unknown, opts: ExecuteOptions): Promise<ExecuteResult<R>> {
    const denied = () => this._profileFailure(id, args, opts.viewer);
    const blocked = denied();
    if (blocked) return blocked;
    try { this.dispatchHook?.(id); } catch { /**/ }
    const desc = this.get(id);
    const buttonKey = opts.buttonKey ?? this.buttonKeyOf(id, args);
    const done = (result: ExecuteResult): ExecuteResult<R> => {
      let eventArgs = args;
      if (desc?.sensitiveArgs?.length && args && typeof args === 'object' && !Array.isArray(args)) {
        const safe = { ...args } as Record<string, unknown>;
        for (const key of desc.sensitiveArgs) delete safe[key];
        eventArgs = safe;
      }
      const eventResult = desc?.sensitiveResult && result.ok ? { ok: true as const, value: '[redacted]' } : result;
      const e: ExecutedEvent = { id, args: eventArgs, origin: opts.origin, buttonKey, result: eventResult };
      for (const l of this._executed) {
        try { l(e); } catch { /* a listener never breaks the dispatch */ }
      }
      return result as ExecuteResult<R>;
    };

    // 1. unknown
    if (!desc) return done(unknownFailure(id));
    // 2. eager capability — BEFORE the mode guard (F20)
    if (!this.isAvailable(desc)) return done({ ok: false, kind: 'unavailable', reason: desc.unavailableReason });
    if (!this._resolveViewer(opts.viewer) && canSubmitNativeCommand(id, args)) {
      return done(await (await import('../project/rv-native-headless-result')).headlessNativeResult(id, args));
    }
    // 3. context + guard (reuses the guard-core texts, never copies them)
    const built = this._buildContext(desc, opts.viewer, opts.context);
    if ('refusal' in built) return done({ ok: false, kind: built.kind, ...built.refusal });
    const ctx: CommandContext = { ...built, commandId: id, origin: opts.origin, signal: opts.signal, isCurrent: opts.isCurrent, nativeCodeSource: opts.nativeCodeSource };
    const openId = ctx.viewer.documentOpenId;
    const root = ctx.viewer.currentModelRoot;
    let contextual = false;
    // Cancellable implementations own their domain cancellation outcome.
    // Other commands must never start after an abort during lazy loading.
    const isCurrent = () => (desc.cancellable === true || !ctx.signal?.aborted) && (opts.isCurrent?.() ?? true)
      && ctx.viewer.documentOpenId === openId && ctx.viewer.currentModelRoot === root
      && (!contextual || (ctx.viewer.modes?.activeMode ?? '') === ctx.mode);
    // Make the same guard available to asynchronous implementations.
    Object.assign(ctx, { isCurrent });
    // 4. lazy impl, then identity recheck (the loader may have taken a while).
    //    A cached impl is taken WITHOUT an await, so an already loaded command
    //    runs synchronously up to its own first await — a key press or a click
    //    has its effect in the same tick, as the direct call it replaced did.
    let impl = this._impls.has(id) ? (this._impls.get(id) ?? null) : await this._loadCurrent(id, desc, denied);
    const afterLoad = denied();
    if (afterLoad) return done(afterLoad);
    contextual = !!impl?.forContext;
    try { if (impl?.forContext) impl = await impl.forContext(ctx); }
    catch (e) {
      return done({ ok: false, kind: e instanceof CommandError ? e.kind ?? 'threw' : 'threw',
        reason: e instanceof Error ? e.message : String(e),
        ...(e instanceof CommandError && e.details ? { details: e.details } : {}) });
    }
    const afterContext = denied();
    if (afterContext) return done(afterContext);
    const lost = this._lost(id, desc);
    if (lost) return done(lost);
    if (!impl || !this.isAvailable(desc)) return done({ ok: false, kind: 'unavailable', reason: desc.unavailableReason });
    if (!isCurrent() || !this._stillSame(ctx)) return done({ ok: false, kind: 'stale', reason: ERR_DOCUMENT_CHANGED });
    // 5. visible
    if (impl.visible && !impl.visible(ctx)) {
      return done({ ok: false, kind: 'invisible', reason: desc.unavailableReason });
    }
    // 6. enabled — THE reason
    let en: CommandEnabled;
    let mutationBlocked = false;
    try {
      const refusal = !desc.readOnly && (desc.scope !== 'none' || desc.macro) && componentMutationRefusal();
      mutationBlocked = !!refusal;
      en = refusal ? desc.mutationRefusal ?? { reason: refusal } : impl.enabled(ctx, args);
    } catch (e) {
      return done({ ok: false, kind: 'threw', reason: e instanceof Error ? e.message : String(e) });
    }
    if (en !== true) {
      try {
        const result = !mutationBlocked && impl.refusalResult?.(ctx, args, en.reason);
        if (result) return done(result);
      } catch (e) {
        return done({ ok: false, kind: 'threw', reason: e instanceof Error ? e.message : String(e) });
      }
      return done({
        ok: false, kind: en.kind ?? 'disabled', reason: en.reason, ...(en.details ? { details: en.details } : {}),
      });
    }
    // 7. second identity recheck right before run
    if (!isCurrent() || !this._stillSame(ctx)) return done({ ok: false, kind: 'stale', reason: ERR_DOCUMENT_CHANGED });
    try {
      const beforeRun = denied();
      if (beforeRun) return done(beforeRun);
      const epochBefore = modelEditEpoch();
      opts.onRun?.(impl);
      const value = await withCommandWrites(id, () => impl.run(ctx, args));
      const failure = isNativeConsentFailure(value) ? value : (value as { error?: unknown } | null)?.error;
      if (isNativeConsentFailure(failure)) return done((await import('../project/rv-native-consent-protocol')).nativeConsentFailure(failure)!);
      if (desc.undoLabel && modelEditEpoch() === epochBefore) bumpModelEditEpoch('model-command');
      return done({ ok: true, value });
    } catch (e) {
      if (isNativeConsentFailure(e)) return done((await import('../project/rv-native-consent-protocol')).nativeConsentFailure(e)!);
      if (e instanceof ReferenceGuardError) return done({
        ok: false, kind: 'refused', reason: e.message, details: { code: e.code, nodePath: e.nodePath },
      });
      const details = e instanceof FollowerModeError ? { code: FOLLOWER_MODE } : e instanceof CommandError ? e.details : undefined;
      return done({
        ok: false, kind: e instanceof FollowerModeError ? 'disabled' : (e instanceof CommandError && e.kind) || 'threw', reason: e instanceof Error ? e.message : String(e),
        ...(details ? { details } : {}),
      });
    }
  }

  /**
   * plan-641 M4 — resolve a command's args against an EARLY captured context,
   * without running it. Loads the implementation lazily (the result does not
   * depend on how long that takes: the context is the captured one), rechecks
   * the document identity and calls the implementation's `resolveArgs`. An
   * implementation without `resolveArgs` hands the args back unchanged
   * (`resolved: false`). Never throws.
   */
  async prepare<A = unknown>(
    id: string, captured: CapturedContext, args: A, viewer?: RVViewer,
  ): Promise<PrepareResult<A>> {
    const denied = () => this._profileFailure(id, args, viewer);
    const blocked = denied();
    if (blocked) return blocked;
    const desc = this.get(id);
    if (!desc) return unknownFailure(id);
    if (!this.isAvailable(desc)) return { ok: false, kind: 'unavailable', reason: desc.unavailableReason };
    const built = this._buildContext(desc, viewer, captured);
    if ('refusal' in built) return { ok: false, kind: built.kind, ...built.refusal };
    const openId = built.viewer.documentOpenId, root = built.viewer.currentModelRoot;
    let impl = this._impls.has(id) ? (this._impls.get(id) ?? null) : await this._loadCurrent(id, desc, denied);
    const afterLoad = denied();
    if (afterLoad) return afterLoad;
    const contextual = !!impl?.forContext;
    try { if (impl?.forContext) impl = await impl.forContext(built); }
    catch (e) {
      return { ok: false, kind: e instanceof CommandError ? e.kind ?? 'threw' : 'threw',
        reason: e instanceof Error ? e.message : String(e),
        ...(e instanceof CommandError && e.details ? { details: e.details } : {}) };
    }
    const afterContext = denied();
    if (afterContext) return afterContext;
    const lost = this._lost(id, desc);
    if (lost) return lost;
    if (!impl || !this.isAvailable(desc)) return { ok: false, kind: 'unavailable', reason: desc.unavailableReason };
    if (!this._stillSame(built) || contextual && (built.viewer.documentOpenId !== openId || built.viewer.currentModelRoot !== root
      || (built.viewer.modes?.activeMode ?? '') !== built.mode)) return { ok: false, kind: 'stale', reason: ERR_DOCUMENT_CHANGED };
    if (!impl.resolveArgs) return { ok: true, args, resolved: false };
    try {
      return { ok: true, args: impl.resolveArgs(built, args as never) as A, resolved: true };
    } catch (e) {
      if (e instanceof ReferenceGuardError) return {
        ok: false, kind: 'refused', reason: e.message, details: { code: e.code, nodePath: e.nodePath },
      };
      return { ok: false, kind: (e instanceof CommandError && e.kind) || 'threw',
        reason: e instanceof Error ? e.message : String(e),
        ...(e instanceof CommandError && e.details ? { details: e.details } : {}) };
    }
  }

  onExecuted(listener: (e: ExecutedEvent) => void): () => void {
    this._executed.add(listener);
    return () => { this._executed.delete(listener); };
  }

  /** The viewer used by dispatch, without reading selection or loading an implementation. */
  getViewer(): RVViewer | undefined { return this._resolveViewer(); }

  /** Capture handle + selection NOW — what the bridge does at call begin. */
  captureContext(viewer?: RVViewer): CapturedContext {
    const v = this._resolveViewer(viewer);
    const h = requireDocument(v, 'editor');
    return {
      handle: isGuardError(h) ? null : h,
      selection: [...(v?.selectionManager?.getSnapshot?.().selectedPaths ?? [])],
    };
  }

  // useSyncExternalStore surface (registration / load version)
  readonly subscribe = (listener: () => void): (() => void) => {
    this._listeners.add(listener);
    return () => { this._listeners.delete(listener); };
  };

  readonly getSnapshot = (): number => this._version;

  /** Test hook: drop the loaded-impl cache and the attached viewer (descriptors stay; eager impls re-seed). */
  _resetForTest(): void {
    for (const id of this._implGen.keys()) this.invalidateImpl(id, this.get(id)?.eagerImpl);
    this._viewer = undefined;
    this._bump();
  }

  // ─── internals ────────────────────────────────────────────────────────

  /**
   * The snapshot moves at once; listeners are told once per macrotask. Switching to the Editor
   * registers ~100 descriptors and completes ~100 preloads in bursts. A synchronous notify per
   * bump (05.12.2026), and then a notify per microtask (LOP #769, 06.12.2026), both re-rendered
   * every command view once per completed preload: each preload resolves in its own promise
   * microtask, each notify forces a SyncLane re-render via useSyncExternalStore, and more than
   * 50 chained sync commits made React throw "Maximum update depth exceeded". One notify per
   * macrotask lets React finish its synchronous work between notifications.
   */
  private _bump(): void {
    this._version++;
    if (this._notifyQueued) return;
    this._notifyQueued = true;
    setTimeout(() => {
      this._notifyQueued = false;
      for (const l of this._listeners) l();
    }, 0);
  }

  /** Load after a cache miss; a second pass only when the generation moved, never for another descriptor. */
  private async _loadCurrent(id: string, desc: AnyDescriptor, denied: () => unknown): Promise<AnyImpl | null> {
    for (let n = 0; n < 2 && this.get(id) === desc; n++) { // plan-2500: registration + generation re-checked after the load's await
      if (denied()) return null;
      const gen = this._implGen.get(id);
      const impl = await this._loadImpl(id);
      if (this.get(id) === desc && this._implGen.get(id) === gen) return impl;
    }
    return null;
  }

  /** Removed answers unknown, replaced answers retry-able. */
  private _lost(id: string, desc: AnyDescriptor): ReturnType<typeof unknownFailure> | null {
    const cur = this.get(id);
    return cur === desc ? null : cur ? { ok: false, kind: 'unavailable', reason: COMMAND_RELOADING_REASON } : unknownFailure(id);
  }

  private _loadImpl(id: string): Promise<AnyImpl | null> {
    if (this._impls.has(id)) return Promise.resolve(this._impls.get(id) ?? null);
    const pending = this._loading.get(id);
    if (pending) return pending;
    const desc = this.get(id);
    if (!desc) return Promise.resolve(null);
    const gen = this._implGen.get(id);
    const p = desc.impl()
      .then((impl) => impl ?? null, () => null)
      .then((impl) => {
        // A re-register while loading owns the slot now.
        if (this._implGen.get(id) !== gen) return null;
        if (this.get(id) === desc) {
          this._impls.set(id, impl);
          this._loading.delete(id);
          this._bump();
        }
        return impl;
      });
    this._loading.set(id, p);
    return p;
  }

  private _profileFailure(id: string, args: unknown, viewer?: RVViewer, probe = false) {
    const reason = commandRefusal(id, args, this._resolveViewer(viewer), probe);
    return reason === null ? null : { ok: false, kind: 'unavailable', reason } as const;
  }

  private _resolveViewer(override?: RVViewer): RVViewer | undefined {
    return override ?? this._viewer ?? getActiveAssetContext()?.viewer;
  }

  private _buildContext(desc: AnyDescriptor, viewerOverride?: RVViewer, pre?: CapturedContext): ContextOrRefusal {
    const viewer = this._resolveViewer(viewerOverride);
    const liveSelection = (): string[] => [...(viewer?.selectionManager?.getSnapshot?.().selectedPaths ?? [])];
    const refusal = !desc.readOnly && (desc.scope !== 'none' || desc.macro) && componentMutationRefusal();
    if (refusal) return { refusal: desc.mutationRefusal ?? { reason: refusal }, kind: 'disabled' };
    if (desc.scope === 'editor' || desc.scope === 'authoring' && viewer?.modes?.activeMode === 'editor') {
      const h = requireDocument(viewer, 'editor');
      if (isGuardError(h)) return { refusal: { reason: h.error }, kind: 'invisible' };
      // An early capture pins the call to the document it STARTED against: a
      // swap between capture and now (same path, other document) is stale.
      if (pre?.handle && pre.handle.documentKey !== h.documentKey) {
        return { refusal: { reason: ERR_DOCUMENT_CHANGED }, kind: 'stale' };
      }
      return {
        viewer: viewer as RVViewer,
        doc: h.doc as AssetDocument,
        selection: pre ? pre.selection : liveSelection(),
        mode: viewer?.modes?.activeMode ?? '',
        handle: pre?.handle ?? h,
      };
    }
    if (!viewer) return { refusal: { reason: ERR_NO_VIEWER }, kind: 'invisible' };
    return {
      viewer,
      doc: null,
      selection: pre ? pre.selection : liveSelection(),
      mode: viewer.modes?.activeMode ?? '',
      handle: null,
    };
  }

  private _stillSame(ctx: CommandContext): boolean {
    if (!ctx.handle) return true;
    if ((ctx.viewer.modes?.activeMode ?? '') !== ctx.mode) return false;
    return sameDocument(ctx.handle);
  }
}

/** The app-wide instance. Tests instantiate their own. */
export const commandRegistry = new CommandRegistry();
