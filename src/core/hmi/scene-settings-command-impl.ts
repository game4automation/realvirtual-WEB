// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Lazy implementation of `scene.setFixedTimeStepHz` (plan-2330 Phase 3a); the
 * descriptor and the rule's documentation are in `scene-settings-commands.ts`.
 *
 * The TARGET document is the one the user edits (commands-mcp 3: the edit is one
 * step in ITS history): in the asset editor the active document — a scene projected
 * into the editor shares the scene's history, a standalone asset has its own — and
 * outside the editor the scene store's document. Its main root carries the setting.
 *
 * The predecessor (`prev`, the undo value), the no-op check and the op are produced
 * INSIDE one slot of the document queue (`RvDocument.applyPlanned`), so two calls in
 * flight never both read the same predecessor (review B2, node-identity 12).
 */

import type { GameViewPlugin } from '../../features/game-view.body';
import type { Object3D } from 'three';
import type { CommandContext, CommandEnabled, CommandImpl } from './rv-command-registry';
import type { RvDocument } from '../ops/rv-document';
import { viewerSceneStores } from '../rv-viewer-scene-stores';
import { freshOpId, type SetSceneSettingOp } from './scene/rv-scene-edits';
import { runLeaseBlocker } from './rv-run-lease';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { documentLockedMessage } from '../editor/rv-document-lock';
import { ERR_DOCUMENT_CHANGED, ERR_EDITOR_ACTIVATING } from '../editor/rv-editor-guard-core';
import { isSimStepHzOption, simStepHzOptions, storedSimStepHz } from '../engine/rv-sim-step';
import { getSceneSettings } from '../engine/rv-asset-reference';
import { PHYSICS_ENABLED_EFFECT, COLLISION_SETTINGS_EFFECT, COLLISION_AUTOMATIC_UNAVAILABLE, collisionDerivationDeclared, sceneSettingsEffect } from './scene-settings-commands';
import { makeSceneComposite } from '../ops/rv-unified-ops';
import { requestCollisionDerivation } from '../viewer/rv-collision-derive-activation';
import { isPresentationField, isSceneSettingsPatchField, SCENE_SETTINGS_START_FIELDS } from '../engine/rv-scene-settings-fields';
import { sceneSettingsPatchRefusal } from './scene-settings-patch-validation';
import type { SetRootComponentFieldOp } from './scene/rv-scene-edits';
import { componentMutationRefusal } from '../rv-view-lock-policy';

export interface PatchSceneSettingsArgs { fields: Record<string, unknown> }
export interface PatchSceneSettingsResult { changed: boolean; message: string }

/** Recheck the captured document and all mutation gates inside its queue slot. */
function guardStartSharingQueue(ctx: CommandContext, document: RvDocument, root: Object3D,
  openId: number, what: string): void {
  if (ctx.signal?.aborted || ctx.isCurrent?.() === false || ctx.viewer.currentModelRoot !== root
    || ctx.viewer.documentOpenId !== openId) throw new Error(ERR_DOCUMENT_CHANGED);
  const current = targetOf(ctx, what);
  if ('reason' in current) throw new Error(current.reason);
  if (current.document !== document) throw new Error(ERR_DOCUMENT_CHANGED);
  const reason = componentMutationRefusal() ?? refusalNow(ctx, what);
  if (reason) throw new Error(reason);
}

/** One document transaction, also for the implicit first StartEnabled write. */
export const patchSceneSettings: CommandImpl<PatchSceneSettingsArgs, PatchSceneSettingsResult> = {
  resolveArgs: (_ctx, args) => ({ fields: structuredClone(args?.fields) }),
  enabled(ctx, args) {
    const reason = componentMutationRefusal() ?? refusalNow(ctx, 'Setting model start and sharing options') ?? sceneSettingsPatchRefusal(args?.fields);
    return reason ? { reason } : true;
  },
  async run(ctx, args) {
    const target = targetOf(ctx, 'Setting model start and sharing options');
    if ('reason' in target) throw new Error(target.reason);
    const { document } = target;
    const root = ctx.viewer.currentModelRoot, openId = ctx.viewer.documentOpenId;
    if (!root) throw new Error('No model is loaded');
    const fields = structuredClone(args.fields);
    const keys = Object.keys(fields);
    const presentation = keys.some(isPresentationField);
    const ready = () => ctx.viewer.features.isActive('game-view') && !ctx.viewer.isPluginDisabled('game-view')
      && ctx.viewer.getPlugin<GameViewPlugin>('game-view')?.isBoundTo(document, root, openId);
    if (presentation) {
      const refusal = sceneSettingsPatchRefusal(fields);
      if (refusal) throw new Error(refusal);
      await ctx.viewer.features.ensure('game-view', 'component:SceneSettings');
    }
    const result = await document.applyPlanned(() => {
      guardStartSharingQueue(ctx, document, root, openId, 'Setting model start and sharing options');
      const reason = sceneSettingsPatchRefusal(fields);
      if (reason) throw new Error(reason);
      if (presentation && !ready()) throw new Error('Document presentation is inactive. Enable game view and retry.');
      const ops = planStartSharingPatch(root, fields);
      return { op: ops.length > 1 ? makeSceneComposite('Set model start and sharing options', ops) : ops[0] ?? null,
        result: { changed: ops.length > 0, message: sceneSettingsEffect(keys) } };
    });
    if (result === null) throw new Error('The document is busy');
    if (presentation && !ready()) return { ...result, message: 'Document updated. Presentation is no longer active.' };
    return result;
  },
};

/** Called only inside the document queue; patch validation and first-edit semantics stay together. */
function planStartSharingPatch(root: Object3D, input: Record<string, unknown>): SetRootComponentFieldOp[] {
  const fields = structuredClone(input);
  const invalid = sceneSettingsPatchRefusal(fields);
  if (invalid) throw new Error(invalid);
  const stored = root.userData.realvirtual?.SceneSettings ?? {};
  if (!Object.hasOwn(stored, 'StartEnabled') && !Object.hasOwn(fields, 'StartEnabled')
    && SCENE_SETTINGS_START_FIELDS.some(field => Object.hasOwn(fields, field))) fields.StartEnabled = true;
  const ops: SetRootComponentFieldOp[] = [];
  for (const [field, value] of Object.entries(fields)) {
    if (!isSceneSettingsPatchField(field)) throw new Error(`Unknown start/sharing field "${field}"`);
    const prev = Object.hasOwn(stored, field) ? stored[field] : undefined;
    if (JSON.stringify(prev) === JSON.stringify(value)) continue;
    ops.push({ id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'setRootComponentField',
      component: 'SceneSettings', field, value, prev: structuredClone(prev),
      componentWasAbsent: !Object.hasOwn(root.userData.realvirtual ?? {}, 'SceneSettings') });
  }
  return ops;
}

/** Args of `scene.setFixedTimeStepHz`. */
export interface SetFixedTimeStepHzArgs {
  /** Step rate in Hz — one of the schema options of `SceneSettings.fixedTimeStepHz`. */
  hz: number;
}

/** Result of `scene.setFixedTimeStepHz`. */
export interface SetFixedTimeStepHzResult {
  /** The model's stored step after the edit (Hz). */
  hz: number;
  /** The stored step before the edit (Hz), null when the file had none. */
  previousHz: number | null;
  /** The step the loop runs with right now (Hz). */
  runningHz: number;
  /** False when `hz` was already stored (no history step). */
  changed: boolean;
  /** True when the new step waits for the next simulation reset or load. */
  pendingReset: boolean;
}

const WHAT = 'Setting the simulation step';

function resolveArgs(_ctx: CommandContext, args: SetFixedTimeStepHzArgs): SetFixedTimeStepHzArgs {
  const raw = (args as { hz?: unknown } | null | undefined)?.hz;
  return { hz: typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : (raw as number) };
}

/** The document the edit lands in, or why there is none / it refuses right now. */
function targetOf(ctx: CommandContext, what = WHAT): { document: RvDocument } | { reason: string } {
  const store = viewerSceneStores.get(ctx.viewer);
  if (ctx.viewer.modes?.activeMode === 'editor') {
    const active = getActiveAssetContext();
    if (!active || active.viewer !== ctx.viewer) return { reason: ERR_EDITOR_ACTIVATING };
    const lock = active.doc.lockOwner;
    if (lock && lock.kind !== 'save') return { reason: documentLockedMessage(lock, what) };
    const document = active.doc.document;
    // A scene projected into the editor: the store's gates hold for its history too.
    if (store && document === store.document && !store.acceptsOps) return { reason: 'The document is busy' };
    return { document };
  }
  if (!store) return { reason: 'No document is open' };
  if (!store.acceptsOps) return { reason: 'The document is busy' };
  return { document: store.document };
}

/** The refusal of the moment (also re-asked inside the queue slot), or null. */
function refusalNow(ctx: CommandContext, what = WHAT): string | null {
  const target = targetOf(ctx, what);
  if ('reason' in target) return target.reason;
  if (!ctx.viewer.currentModelRoot) return 'No model is loaded';
  if (runLeaseBlocker()) return 'experiment-running';
  return null;
}

function enabled(ctx: CommandContext, raw: SetFixedTimeStepHzArgs): CommandEnabled {
  const refusal = refusalNow(ctx);
  if (refusal) return { reason: refusal };
  const { hz } = resolveArgs(ctx, raw);
  if (!isSimStepHzOption(hz)) {
    return {
      reason: `hz must be one of ${simStepHzOptions().join(', ')}`,
      details: { options: [...simStepHzOptions()] },
    };
  }
  return true;
}

/** The stored step of `root` as a predecessor: a number, or null (absent / invalid → undo removes it). */
function previousOf(root: Object3D): number | null {
  const stored = storedSimStepHz(root);
  return typeof stored === 'number' && Number.isFinite(stored) ? stored : null;
}

export const setFixedTimeStepHz: CommandImpl<SetFixedTimeStepHzArgs, SetFixedTimeStepHzResult> = {
  resolveArgs,
  enabled,
  async run(ctx, raw) {
    const { hz } = resolveArgs(ctx, raw);
    const target = targetOf(ctx);
    if ('reason' in target) throw new Error(target.reason);
    const { document } = target;
    const root = ctx.viewer.currentModelRoot;
    if (!root) throw new Error('No model is loaded');
    const planned = await document.applyPlanned(() => {
      // Asked again ON the queue: an op queued before this one may have changed the
      // document, the model or the gates since `enabled` answered.
      if (ctx.viewer.currentModelRoot !== root) throw new Error(ERR_DOCUMENT_CHANGED);
      const current = targetOf(ctx);
      if ('reason' in current) throw new Error(current.reason);
      if (current.document !== document) throw new Error(ERR_DOCUMENT_CHANGED);
      if (runLeaseBlocker()) throw new Error('experiment-running');
      const previousHz = previousOf(root);
      if (previousHz === hz) return { op: null, result: { previousHz, changed: false } };
      const op: SetSceneSettingOp = {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setSceneSetting', field: 'fixedTimeStepHz', value: hz, prev: previousHz,
      };
      return { op, result: { previousHz, changed: true } };
    });
    // `null` = the document refused ops at that moment (a base swap / load) — nothing ran.
    if (planned === null) throw new Error('The document is busy');
    const runningHz = ctx.viewer.loop?.fixedTimeStepHz ?? hz;
    return { hz, previousHz: planned.previousHz, runningHz, changed: planned.changed, pendingReset: runningHz !== hz };
  },
};

export interface SetPhysicsEnabledArgs { value: boolean | null }
export interface SetPhysicsEnabledResult extends SetPhysicsEnabledArgs {
  previousValue: boolean | null;
  changed: boolean;
  message: string;
}

const PHYSICS_WHAT = 'Setting model physics';
function physicsArgs(_ctx: CommandContext, args: SetPhysicsEnabledArgs): SetPhysicsEnabledArgs {
  return { value: args?.value };
}
function physicsValidation(value: unknown): string | null {
  return value === null || typeof value === 'boolean' ? null : 'value must be true, false or null';
}

/** Authored preference only: the physics registry keeps the state established at load. */
export const setPhysicsEnabled: CommandImpl<SetPhysicsEnabledArgs, SetPhysicsEnabledResult> = {
  resolveArgs: physicsArgs,
  enabled(ctx, args) {
    const reason = refusalNow(ctx, PHYSICS_WHAT) ?? physicsValidation(args?.value);
    return reason ? { reason } : true;
  },
  async run(ctx, args) {
    const { value } = physicsArgs(ctx, args);
    const target = targetOf(ctx, PHYSICS_WHAT);
    if ('reason' in target) throw new Error(target.reason);
    const { document } = target;
    const root = ctx.viewer.currentModelRoot;
    if (!root) throw new Error('No model is loaded');
    const planned = await document.applyPlanned(() => {
      if (ctx.viewer.currentModelRoot !== root) throw new Error(ERR_DOCUMENT_CHANGED);
      const current = targetOf(ctx, PHYSICS_WHAT);
      if ('reason' in current) throw new Error(current.reason);
      if (current.document !== document) throw new Error(ERR_DOCUMENT_CHANGED);
      if (runLeaseBlocker()) throw new Error('experiment-running');
      const invalid = physicsValidation(value);
      if (invalid) throw new Error(invalid);
      const previousValue = getSceneSettings(root)?.physicsEnabled ?? null;
      const absent = !Object.hasOwn(root.userData.realvirtual?.SceneSettings ?? {}, 'physicsEnabled');
      if (previousValue === value && (value !== null || absent)) return { op: null, result: { previousValue, changed: false } };
      const op: SetSceneSettingOp = {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setSceneSetting', field: 'physicsEnabled', value, prev: previousValue,
      };
      return { op, result: { previousValue, changed: true } };
    });
    if (planned === null) throw new Error('The document is busy');
    return { value, ...planned, message: PHYSICS_ENABLED_EFFECT };
  },
};

export interface SetCollisionPairsArgs { value: 'Marked' | 'Automatic' | null }
export interface SetCollisionPairsResult extends SetCollisionPairsArgs {
  previousValue: unknown;
  changed: boolean;
  message: string;
}
export interface SetCollisionStartToleranceArgs { mm?: number | null; deg?: number | null }
export interface SetCollisionStartToleranceResult extends SetCollisionStartToleranceArgs {
  previous: { mm?: unknown; deg?: unknown };
  changed: boolean;
  message: string;
}

const COLLISION_WHAT = 'Setting collision preferences';

function collisionPairsValidation(ctx: CommandContext, value: unknown): string | null {
  if (value !== null && value !== 'Marked' && value !== 'Automatic') return 'value must be Marked, Automatic or null';
  return value === 'Automatic' && !collisionDerivationDeclared(ctx.viewer) ? COLLISION_AUTOMATIC_UNAVAILABLE : null;
}
function toleranceArgs(_ctx: CommandContext, args: SetCollisionStartToleranceArgs): SetCollisionStartToleranceArgs {
  // Resolve the partial edit once; omitted axes remain untouched, null removes.
  return { ...(args?.mm !== undefined ? { mm: args.mm } : {}), ...(args?.deg !== undefined ? { deg: args.deg } : {}) };
}
function toleranceValidation(args: SetCollisionStartToleranceArgs): string | null {
  if (args?.mm === undefined && args?.deg === undefined) return 'Provide mm or deg';
  for (const axis of ['mm', 'deg'] as const) {
    const value = args?.[axis];
    if (value !== undefined && value !== null && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
      return `${axis} must be a finite number greater than 0 or null`;
    }
  }
  return null;
}

/** Capture predecessors and validate on the same document queue as plan-2523. */
async function applyCollisionEdit<T>(ctx: CommandContext, validate: () => string | null,
  plan: (root: Object3D) => { ops: SetSceneSettingOp[]; result: T },
): Promise<T & { changed: boolean; message: string }> {
  const target = targetOf(ctx, COLLISION_WHAT);
  if ('reason' in target) throw new Error(target.reason);
  const { document } = target, root = ctx.viewer.currentModelRoot;
  if (!root) throw new Error('No model is loaded');
  const planned = await document.applyPlanned(() => {
    if (ctx.viewer.currentModelRoot !== root) throw new Error(ERR_DOCUMENT_CHANGED);
    const current = targetOf(ctx, COLLISION_WHAT);
    if ('reason' in current) throw new Error(current.reason);
    if (current.document !== document) throw new Error(ERR_DOCUMENT_CHANGED);
    if (runLeaseBlocker()) throw new Error('experiment-running');
    const invalid = validate();
    if (invalid) throw new Error(invalid);
    const { ops, result } = plan(root);
    return {
      op: ops.length > 1 ? makeSceneComposite('Set collision start tolerance', ops) : ops[0] ?? null,
      result: { ...result, changed: ops.length > 0 },
    };
  });
  if (planned === null) throw new Error('The document is busy');
  return { ...planned, message: COLLISION_SETTINGS_EFFECT };
}

/** Pure document edit: runtime collision policy is established at load/reset. */
export const setCollisionPairs: CommandImpl<SetCollisionPairsArgs, SetCollisionPairsResult> = {
  resolveArgs: (_ctx, args) => ({ value: args?.value }),
  enabled(ctx, args) {
    const reason = refusalNow(ctx, COLLISION_WHAT) ?? collisionPairsValidation(ctx, args?.value);
    return reason ? { reason } : true;
  },
  async run(ctx, { value }) {
    const root = ctx.viewer.currentModelRoot, load = ctx.viewer.loadGeneration;
    const target = targetOf(ctx, COLLISION_WHAT);
    if ('reason' in target) throw new Error(target.reason);
    const { document } = target;
    const result = await applyCollisionEdit(ctx, () => collisionPairsValidation(ctx, value), root => {
      const previousValue = root.userData.realvirtual?.SceneSettings?.collisionPairs ?? null;
      const absent = !Object.hasOwn(root.userData.realvirtual?.SceneSettings ?? {}, 'collisionPairs');
      const ops: SetSceneSettingOp[] = previousValue === value && (value !== null || absent) ? [] : [{
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setSceneSetting', field: 'collisionPairs', value, prev: previousValue,
      }];
      return { ops, result: { value, previousValue } };
    });
    // Only the committed command prepares code. History executors remain pure
    // document edits, and runtime policy still waits for load/reset.
    const prepare = (): void => {
      const current = targetOf(ctx, COLLISION_WHAT);
      if (!('reason' in current) && current.document === document
        && ctx.viewer.currentModelRoot === root && ctx.viewer.loadGeneration === load) requestCollisionDerivation(ctx.viewer);
    };
    if (result.changed && value === 'Automatic') {
      if (!document.inTransaction) prepare();
      else {
        // A batch may still roll back. Its first notification after closing
        // either carries a committed history generation or no change at all.
        const generation = document.changeSeq;
        const off = document.subscribe(() => {
          if (document.inTransaction) return;
          off();
          if (document.changeSeq !== generation) prepare();
        });
      }
    }
    return result;
  },
};

export const setCollisionStartTolerance: CommandImpl<SetCollisionStartToleranceArgs, SetCollisionStartToleranceResult> = {
  resolveArgs: toleranceArgs,
  enabled(ctx, args) {
    const reason = refusalNow(ctx, COLLISION_WHAT) ?? toleranceValidation(args);
    return reason ? { reason } : true;
  },
  async run(ctx, raw) {
    const args = toleranceArgs(ctx, raw);
    return applyCollisionEdit(ctx, () => toleranceValidation(args), root => {
      const settings = root.userData.realvirtual?.SceneSettings;
      const previous: SetCollisionStartToleranceResult['previous'] = {}, ops: SetSceneSettingOp[] = [];
      for (const [axis, field] of [['mm', 'collisionStartToleranceMm'], ['deg', 'collisionStartToleranceDeg']] as const) {
        const value = args[axis];
        if (value === undefined) continue;
        const prev = settings?.[field] ?? null;
        previous[axis] = prev;
        const absent = !Object.hasOwn(root.userData.realvirtual?.SceneSettings ?? {}, field);
        if (prev === value && (value !== null || absent)) continue;
        ops.push({ id: freshOpId(), ts: Date.now(), schemaV: 1, kind: 'setSceneSetting', field, value, prev });
      }
      return { ops, result: { ...args, previous } };
    });
  },
};
