// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-edit-target — the write-path seam between the inspector/editors and the
 * active document.
 *
 * Outside the asset editor, field edits flow into the SceneStore op log
 * (hmi / des / planner — the session/layout document). Inside the editor
 * workspace, the SAME inspector UI must write into the AssetDocument instead
 * (the GLB being authored). This module carries that routing decision:
 *
 * - `getActiveEditTarget()` returns the asset adapter while the asset-editor
 *   plugin is active, else the SceneStore adapter (which emits ops IDENTICAL
 *   to the historical direct `getSceneStore().applyOp(...)` calls, or reports
 *   itself unavailable pre-boot so callers keep their legacy fallback).
 *
 * Optional methods (`addComponent?`, `removeComponent?`, `setNodeVisible?`)
 * double as UI capability flags: the inspector shows the corresponding
 * affordance only when the active target defines it.
 *
 * ## What is deliberately NOT on this interface (plan-703 Phase 3)
 *
 * `transformNode`, `renameNode` and `deleteNode` were declared here and
 * implemented by the asset adapter, but **nothing ever called them through the
 * seam** — every editor flow reaches for `AssetDocument` directly
 * (`EditorTransformTool`, `kinematics/transform-actions`, `rv-cadlink-reimport`,
 * the MCP editor tools). They were removed rather than given consumers,
 * because a capability flag nobody reads cannot gate a UI affordance, and
 * carrying it into the unified document would have set three method names in
 * concrete on the strength of an interface that never bore weight. The three
 * op kinds themselves are untouched and keep their executors; what went is the
 * unused routing surface.
 */

import { runLeaseBlocker } from './rv-run-lease';
import { getSceneStore } from './scene/scene-store-singleton';
import { freshOpId } from '../ops/rv-op-utils';
import type { AssetDocument } from '../editor/rv-asset-document';
import type { NativeEditOptions } from '../project/rv-native-consent-protocol';
import type { RvOp } from '../ops/rv-unified-ops';

/**
 * Where an accepted op actually ENDS UP — a different question from whether it
 * was accepted (plan-394 §2.6).
 *
 *   'asset' — the AssetDocument; `web_editor_save` writes it into the asset GLB.
 *   'scene' — the scene op log; the debounced draft autosave bakes it into the
 *             draft body. **Optimistic, not guaranteed:** `_loadIntoWorkspace`
 *             CANCELS the autosave rather than flushing it, so an edit made less
 *             than the debounce interval before a model switch is lost.
 *   'none'  — accepted and persisted nowhere.
 *   'variant' — the variant in the scene (plan-2013 §2.6): the edit runs through the
 *             parameter apply transaction (one reset) and lands in the variant store,
 *             never in the scene op log; saved with the variants, not as a base value.
 */
export type PersistenceTarget = 'asset' | 'scene' | 'none' | 'variant';

export interface EditTarget {
  /** True when the target can accept ops right now (SceneStore may be absent pre-boot). */
  readonly available: boolean;
  /**
   * Where accepted ops land, when the target knows. `available` alone cannot
   * answer it: a TRANSIENT workspace (an Example model, a shared link) accepts
   * ops, supports undo and reports `available: true`, yet `_afterOpsChanged`
   * returns before every persistence path — the autosave timer is never even
   * scheduled. Anything that reports a durable write to a caller has to consult
   * this, not `available` (see `getActivePersistenceTarget`).
   */
  readonly persistsTo?: PersistenceTarget;
  /**
   * The document instance ops of this target land in (plan-512). Serialising
   * callers key on it rather than on the target object, because one document
   * can be reached through different target objects (the asset editor swaps
   * its adapter while the document stays). Undefined → key on the target.
   */
  readonly documentKey?: object;
  /** Asset authoring document, absent for scene and variant targets. */
  readonly assetDocument?: AssetDocument;
  /**
   * Fire-and-forget field edit. A target MAY return the op's promise so a
   * caller can tell when it settled (plan-774: the editor's document does); it is
   * already observed by the target — never required, never awaited for errors.
   */
  setField(nodePath: string, componentType: string, fieldName: string, value: unknown, prev: unknown): void | Promise<void>;
  /**
   * Awaitable `setField` (plan-512): resolves once the op has been applied,
   * rejects when it was not. Inside a transaction a rejection is what makes the
   * transaction roll back — the fire-and-forget `setField` cannot report it.
   * Optional: a target without it keeps working through `setField`.
   */
  setFieldAsync?(nodePath: string, componentType: string, fieldName: string, value: unknown, prev: unknown,
    options?: NativeEditOptions & { socketReference?: import('./scene/rv-scene-edits').SetFieldOp['socketReference'] }): Promise<void>;
  /** One field op replaces the socket reference and its qualifiers atomically (`options.onRecorded`: plan-2596). */
  setSocketReferenceAsync?(nodePath: string, value: Record<string, unknown>, prev: Record<string, unknown> | undefined,
    options?: NativeEditOptions): Promise<void>;
  /** The value an unset inherits; undefined lets the schema default take effect. */
  inheritedFieldValue?(nodePath: string, componentType: string, fieldName: string): unknown;
  unsetField(nodePath: string, componentType: string, fieldName: string, prev: unknown): void;
  unsetFieldAsync?(nodePath: string, componentType: string, fieldName: string, prev: unknown): Promise<void>;
  withTransaction(label: string, fn: () => Promise<void>): Promise<void>;
  /** Publish now, or after the owning outer transaction commits; discard on rollback. */
  afterTransactionCommit?(publish: () => void): void;
  /**
   * Synchronous pre-check of a field edit (plan-2013 §2.6, Gate R1 #5): admission and lock.
   * Defined only by targets that can refuse; a refusal is returned to the caller (the
   * inspector shows it, MCP reports it) and nothing is written — no optimistic overlay entry.
   */
  trySetField?(nodePath: string, componentType: string, fieldName: string, value: unknown): { ok: true } | { ok: false; reason: string; code?: 'shared-field' };
  /** Target-own undo / redo (the variant target's tuple stack). Undefined ⇒ the scene op log's. */
  undo?(): Promise<boolean>;
  redo?(): Promise<boolean>;
  // Editor-only capabilities — undefined ⇒ the UI hides the affordance.
  addComponent?(nodePath: string, baseType: string, fields: Record<string, unknown>): string;
  removeComponent?(nodePath: string, componentType: string): void;
  setNodeVisible?(nodePath: string, visible: boolean): void;
  /** Authored node extra; null/empty removes it. Absent on variant targets. */
  setNodeTag?(nodePath: string, tag: string | null): void;
  /**
   * Current camera as `{ position, target }` in viewer coordinates (plan-522
   * "Save current view" on a maintenance step). Editor-only; undefined ⇒ the
   * inspector shows no capture button.
   */
  captureView?(): { position: [number, number, number]; target: [number, number, number] };
}

/** SceneStore adapter — reproduces the exact op emission the inspector and
 *  scene-field-ops used before the seam existed. */
// Lazy default: a module cycle may evaluate this file before scene-store-singleton.
function createSceneStoreTarget(storeOf: () => ReturnType<typeof getSceneStore> = () => getSceneStore()): EditTarget {
  return {
    trySetField() {
      return runLeaseBlocker() ? { ok: false, reason: 'experiment-running' } : { ok: true };
    },
    get available(): boolean {
      return storeOf() !== null;
    },
    get persistsTo(): PersistenceTarget {
      const store = storeOf();
      if (!store) return 'none';
      return store.isTransient() ? 'none' : 'scene';
    },
    get documentKey(): object | undefined {
      return storeOf() ?? undefined;
    },
    setField(nodePath, componentType, fieldName, value, prev): void {
      const store = storeOf();
      if (!store) return;
      void store.applyOp({
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setField', nodePath, componentType, fieldName, value, prev,
      });
    },
    setFieldAsync(nodePath, componentType, fieldName, value, prev, options): Promise<void> {
      const store = storeOf();
      if (!store) return Promise.resolve();
      return store.applyOp({
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setField', nodePath, componentType, fieldName, value, prev,
        ...(options?.socketReference ? { socketReference: structuredClone(options.socketReference) } : {}),
      }, options);
    },
    setSocketReferenceAsync(nodePath, value, prev, options): Promise<void> {
      const store = storeOf();
      if (!store) return Promise.reject(new Error('No editable document is available'));
      return store.applyOp({
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setField', nodePath, componentType: 'AssetReference', fieldName: 'assetId',
        value: value.assetId, prev: prev?.assetId,
        socketReference: { value: structuredClone(value), prev: prev === undefined ? undefined : structuredClone(prev) },
      }, options);
    },
    unsetField(nodePath, componentType, fieldName, prev): void {
      const store = storeOf();
      if (!store) return;
      void store.applyOp({
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'unsetField', nodePath, componentType, fieldName, prev,
      });
    },
    async withTransaction(label, fn): Promise<void> {
      const store = storeOf();
      if (!store) { await fn(); return; }
      await store.withTransaction(label, fn);
    },
    afterTransactionCommit(publish): void {
      const store = storeOf();
      if (store) store.document.afterTransactionCommit(publish);
    },
  };
}

const sceneStoreTarget = createSceneStoreTarget();

/** Capture the document behind the shared adapter for an awaited command. */
export function bindEditTarget(target: EditTarget): EditTarget {
  if (target !== sceneStoreTarget) return target;
  const store = getSceneStore();
  return createSceneStoreTarget(() => store);
}

let _override: EditTarget | null = null;
let _version = 0;
const _listeners = new Set<() => void>();

/** Install (or clear) the asset-editor target. Called by the AssetEditorPlugin
 *  on mode activate/deactivate. */
export function setActiveEditTarget(target: EditTarget | null): void {
  _override = target;
  _version++;
  for (const fn of _listeners) fn();
}

/** The currently active edit target (the editor's document in editor mode, else SceneStore). */
export function getActiveEditTarget(): EditTarget {
  return _override ?? sceneStoreTarget;
}

/** Read the inherited value for an owner-command reset without applying an unset first.
 * Own-node field ops retain the base in their inverse payloads. Rewind those payloads
 * in memory; the document remains the only source of truth, including after undo/redo. */
export function inheritedFieldValueOf(nodePath: string, componentType: string, fieldName: string, current: unknown): unknown {
  const target = getActiveEditTarget();
  if (target.inheritedFieldValue) return target.inheritedFieldValue(nodePath, componentType, fieldName);
  const document = target.assetDocument?.document ?? getSceneStore()?.document;
  let value = current, path = nodePath, stopped = false;
  const unmove = (after: string, before: string) => {
    if (path === after || path.startsWith(after + '/')) path = before + path.slice(after.length);
  };
  const rewind = (ops: readonly RvOp[]): void => {
    for (let i = ops.length - 1; i >= 0 && !stopped; i--) {
      const op = ops[i];
      if (op.kind === 'composite') { rewind(op.ops); continue; }
      if (op.kind === 'editorReturn' || op.kind === 'integrateReference') { stopped = true; return; }
      if (op.kind === 'renameNode') {
        unmove(op.nodePath.slice(0, op.nodePath.lastIndexOf('/') + 1) + op.name, op.nodePath);
      } else if (op.kind === 'reparentNode') {
        const parent = op.newParentPath || op.nodePath.split('/')[0];
        unmove(parent + '/' + op.nodePath.split('/').pop(), op.nodePath);
      }
      if (!('nodePath' in op) || op.nodePath !== path) continue;
      if (op.kind === 'addNode') { value = op.spec.components?.[componentType]?.[fieldName]; stopped = true; }
      else if (op.kind === 'createNode') { value = undefined; stopped = true; }
      else if (op.kind === 'cloneNode') stopped = true;
      else if ('componentType' in op && op.componentType === componentType) {
        if ((op.kind === 'setField' || op.kind === 'unsetField') && op.fieldName === fieldName) value = op.prev;
        else if (op.kind === 'addComponent') value = undefined;
        else if (op.kind === 'removeComponent') value = op.prevFields[fieldName];
      }
    }
  };
  if (document) rewind(document.ops);
  return value;
}

/**
 * Where a write through the active target would actually be KEPT.
 *
 * The honest answer to "did that stick?", and it needs TWO signals rather than
 * one (plan-394 §2.6): `available` is `true` for a transient workspace exactly
 * as it is for a normal one, so a tool deriving durability from `available`
 * alone reports success for edits that are discarded on reload.
 *
 * An installed override that does not declare `persistsTo` is treated as
 * `'asset'`: the only thing that ever installs one is the asset-editor plugin,
 * whose target wraps an `AssetDocument`.
 */
export function getActivePersistenceTarget(): PersistenceTarget {
  const target = getActiveEditTarget();
  if (!target.available) return 'none';
  return target.persistsTo ?? 'asset';
}

// The asset-editor target installs ASYNCHRONOUSLY after mode activation (the
// plugin awaits the base-model load first), so UI that gates on editor-only
// capabilities needs a change signal — useSyncExternalStore-compatible pair.

/**
 * Undo / redo through the active target when it has its own history (plan-2013 §2.6: the
 * variant in the scene). Returns `null` when the caller should use the scene op log.
 */
export function activeHistoryStep(kind: 'undo' | 'redo'): Promise<boolean> | null {
  const t = getActiveEditTarget();
  const step = kind === 'undo' ? t.undo : t.redo;
  return step ? step.call(t) : null;
}

/** Subscribe to edit-target install/clear. Returns the unsubscribe. */
export function subscribeEditTarget(fn: () => void): () => void {
  _listeners.add(fn);
  return () => _listeners.delete(fn);
}

/** Monotonic version, bumped on every setActiveEditTarget call. */
export function getEditTargetVersion(): number {
  return _version;
}
