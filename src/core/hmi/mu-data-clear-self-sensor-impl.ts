// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Lazy implementation of `muData.clearSelfSensorReferences` (plan-2396 phase 1): older files point
 * a BarcodeReader / MUDataWriter `Sensor` explicitly at the Sensor on the component's own node.
 * An empty reference now means exactly that, so those references can be cleared. The command
 * clears ONLY references that resolve to the sensor on the own node (a reference to another
 * sensor stays); everything is one history step of the target document (commands-mcp 3) and one
 * macro line (commands-mcp 6). Loading never writes (node-identity 2): this runs only on request.
 */

import type { Object3D } from 'three';
import type { CommandContext, CommandEnabled, CommandImpl } from './rv-command-registry';
import type { RvDocument } from '../ops/rv-document';
import { getSceneStore } from './scene/scene-store-ref';
import { componentSetFields } from './component-commands';
import { getActiveEditTarget } from './rv-edit-target';
import { runLeaseBlocker } from './rv-run-lease';
import { getActiveAssetContext } from '../editor/active-asset-store';
import { documentLockedMessage } from '../editor/rv-document-lock';
import { ERR_DOCUMENT_CHANGED, ERR_EDITOR_ACTIVATING } from '../editor/rv-editor-guard-core';
import type { ComponentRef } from '../engine/rv-node-registry';
import { RVSensor } from '../engine/rv-sensor';

/** Result of `muData.clearSelfSensorReferences`. */
export interface ClearSelfSensorReferencesResult {
  /** Number of references cleared (0 = nothing to do, no history step). */
  cleared: number;
  /** One entry per cleared reference. */
  items: { path: string; componentType: string }[];
}

const STATION_TYPES = ['MUDataWriter', 'BarcodeReader'] as const;
const WHAT = 'Clearing sensor references';

function targetOf(ctx: CommandContext): { document: RvDocument } | { reason: string } {
  const store = getSceneStore();
  if (ctx.viewer.modes?.activeMode === 'editor') {
    const active = getActiveAssetContext();
    if (!active || active.viewer !== ctx.viewer) return { reason: ERR_EDITOR_ACTIVATING };
    const lock = active.doc.lockOwner;
    if (lock && lock.kind !== 'save') return { reason: documentLockedMessage(lock, WHAT) };
    const document = active.doc.document;
    if (store && document === store.document && !store.acceptsOps) return { reason: 'The document is busy' };
    return { document };
  }
  if (!store) return { reason: 'No document is open' };
  if (!store.acceptsOps) return { reason: 'The document is busy' };
  return { document: store.document };
}

function refusalNow(ctx: CommandContext): string | null {
  const target = targetOf(ctx);
  if ('reason' in target) return target.reason;
  if (!ctx.viewer.currentModelRoot) return 'No model is loaded';
  if (runLeaseBlocker()) return 'experiment-running';
  return null;
}

interface SelfReference { path: string; componentType: string }

/** Every station whose explicit Sensor reference resolves to the sensor on its own node. */
export function findSelfSensorReferences(ctx: CommandContext): SelfReference[] {
  const registry = ctx.viewer.registry;
  const out: SelfReference[] = [];
  const seen = new Set<Object3D>();
  registry?.forEachNode((path: string, node: Object3D) => {
    // Aliases enumerate the same object; edit each block once at its canonical path.
    if (seen.has(node)) return;
    seen.add(node);
    const canonicalPath = registry.getPathForNode(node) ?? path;
    const rv = node.userData?.realvirtual as Record<string, { Sensor?: unknown } | undefined> | undefined;
    if (!rv) return;
    for (const type of Object.keys(rv)) {
      if (!STATION_TYPES.some(base => base === type.replace(/_\d+$/, ''))) continue;
      const raw = rv[type]?.Sensor;
      if (raw === undefined || raw === null || raw === '') continue;
      // Resolve this exact extras block, never another station instance on the node.
      const sensor = registry.resolve(raw as ComponentRef, undefined, node).sensor;
      if (!(sensor instanceof RVSensor) || sensor.node !== node) continue;
      out.push({ path: canonicalPath, componentType: type });
    }
  });
  return out;
}

export const clearSelfSensorReferences: CommandImpl<Record<string, never>, ClearSelfSensorReferencesResult> = {
  enabled(ctx): CommandEnabled {
    const refusal = refusalNow(ctx);
    return refusal ? { reason: refusal } : true;
  },
  resolveArgs: (_ctx, args) => args ?? {},
  async run(ctx) {
    const target = targetOf(ctx);
    if ('reason' in target) throw new Error(target.reason);
    const { document } = target;
    const root = ctx.viewer.currentModelRoot;
    if (!root) throw new Error('No model is loaded');
    const found = findSelfSensorReferences(ctx);
    if (found.length === 0) return { cleared: 0, items: [] };
    const transactionTarget = ctx.viewer.modes?.activeMode === 'editor'
      ? getActiveAssetContext()!.doc : getActiveEditTarget();
    await transactionTarget.withTransaction('Clear self sensor references', async () => {
      for (const item of found) {
        if (ctx.viewer.currentModelRoot !== root) throw new Error(ERR_DOCUMENT_CHANGED);
        const current = targetOf(ctx);
        if ('reason' in current || current.document !== document) throw new Error(ERR_DOCUMENT_CHANGED);
        const args = { path: item.path, type: item.componentType, props: '{"Sensor":null}' };
        const enabled = componentSetFields.enabled(ctx, args);
        if (enabled !== true) throw new Error(enabled.reason);
        // Direct implementation call keeps one registry dispatch and one macro line.
        const result = await componentSetFields.run(ctx, args) as {
          applied?: Record<string, unknown>; rejected?: { reason: string }[];
          reason?: string; error?: string;
        };
        if (!result.applied || result.applied.Sensor !== null) {
          throw new Error(result.reason ?? result.error ?? result.rejected?.[0]?.reason ?? 'Sensor reference was not cleared');
        }
      }
    });
    return { cleared: found.length, items: found.map(({ path, componentType }) => ({ path, componentType })) };
  },
};
