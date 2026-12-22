// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandContext, CommandImpl } from '../../core/hmi/rv-command-registry';
import { getSceneStore } from '../../core/hmi/scene/scene-store-ref';
import { freshOpId, type SetSceneSettingOp } from '../../core/hmi/scene/rv-scene-edits';
import { getSceneSettings } from '../../core/engine/rv-asset-reference';
import { getViewLockPolicy } from '../../core/rv-view-lock-policy';
import { runLeaseBlocker } from '../../core/hmi/rv-run-lease';
import { ERR_DOCUMENT_CHANGED } from '../../core/editor/rv-editor-guard-core';

interface GridArgs { value: number }
interface GridResult extends GridArgs { previousValue: number | null; changed: boolean }

function refusal(ctx: CommandContext, value: unknown): string | null {
  if (getViewLockPolicy().readOnlyInspector) return 'The model is read-only in this view';
  if (ctx.viewer.modes?.activeMode !== 'planner') return 'Edit in the planner';
  if (!ctx.viewer.getPlugin('layout-planner')) return 'Layout planner is unavailable';
  if (!ctx.viewer.currentModelRoot) return 'No model is loaded';
  const store = getSceneStore();
  if (!store) return 'No document is open';
  if (!store.acceptsOps) return 'The document is busy';
  if (runLeaseBlocker()) return 'experiment-running';
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? null : 'value must be a finite number greater than 0 (mm)';
}

/** One queue slot resolves the predecessor and books one op in the document history. */
export const setGridSize: CommandImpl<GridArgs, GridResult> = {
  resolveArgs: (_ctx, args) => ({ value: args?.value }),
  enabled(ctx, args) {
    const reason = refusal(ctx, args?.value);
    return reason ? { reason } : true;
  },
  async run(ctx, args) {
    const reason = refusal(ctx, args?.value);
    if (reason) throw new Error(reason);
    const store = getSceneStore()!, document = store.document, root = ctx.viewer.currentModelRoot!, openId = ctx.viewer.documentOpenId;
    const value = args.value;
    const planned = await document.applyPlanned(() => {
      if (ctx.viewer.currentModelRoot !== root || ctx.viewer.documentOpenId !== openId || getSceneStore()?.document !== document) throw new Error(ERR_DOCUMENT_CHANGED);
      const current = refusal(ctx, value);
      if (current) throw new Error(current);
      const previousValue = getSceneSettings(root)?.gridSizeMm ?? null;
      if (previousValue === value) return { op: null, result: { previousValue, changed: false } };
      const op: SetSceneSettingOp = {
        id: freshOpId(), ts: Date.now(), schemaV: 1,
        kind: 'setSceneSetting', field: 'gridSizeMm', value, prev: previousValue,
      };
      return { op, result: { previousValue, changed: true } };
    });
    if (planned === null) throw new Error('The document is busy');
    return { value, ...planned };
  },
};
