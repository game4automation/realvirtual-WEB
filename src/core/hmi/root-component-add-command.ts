// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandImpl } from './rv-command-registry';
import { getSceneStore } from './scene/scene-store-ref';
import { ROOT_OCCURRENCE } from '../engine/rv-node-id';
import { isRootComponentType } from '../engine/rv-root-component-types';
import { getRawOdtDef } from '../engine/rv-component-registry';
import { componentMutationRefusal } from '../rv-view-lock-policy';
import { freshOpId } from '../ops/rv-op-utils';
import { fieldRejection } from './component-commands';
import type { RootComponentType } from '../engine/rv-root-component-types';

interface Args { path: string; type: string; props?: string }

/** Document root metadata uses the existing scene-extras field ops and history. */
export const addRootComponent: CommandImpl<Args, unknown> = {
  resolveArgs(_ctx, args) {
    const defaults = Object.fromEntries(Object.entries(getRawOdtDef(args.type)?.properties ?? {})
      .filter(([, rule]) => rule.default !== undefined).map(([field, rule]) => [field, rule.default]));
    const supplied = JSON.parse(args.props ?? '{}');
    if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw new Error('Expected component fields');
    return { path: args.path, type: args.type, props: JSON.stringify({ ...defaults, ...supplied }) };
  },
  enabled(ctx, args) {
    const refusal = componentMutationRefusal();
    if (refusal) return { reason: refusal };
    if (ctx.mode === 'editor') return { reason: 'Use editor.addComponent in the asset editor' };
    if (!isRootComponentType(args.type)) return { reason: 'Not a declared root component' };
    const root = ctx.viewer.currentModelRoot;
    if (!root || ctx.viewer.registry?.getNode(args.path) !== root
      || ctx.viewer.registry.rootOfOccurrence(ROOT_OCCURRENCE) !== root) return { reason: 'Requires the document root' };
    if (Object.hasOwn(root.userData.realvirtual ?? {}, args.type)) return { reason: 'Component already exists' };
    const store = getSceneStore();
    if (!store || !store.acceptsOps || !getRawOdtDef(args.type)) return { reason: 'Document is unavailable' };
    return true;
  },
  async run(ctx, args) {
    args = addRootComponent.resolveArgs!(ctx, args);
    const fields = JSON.parse(args.props ?? '{}') as Record<string, unknown>;
    const entries = Object.entries(fields);
    if (!entries.length) throw new Error('Component requires declared default fields');
    for (const [field, value] of entries) {
      const refusal = fieldRejection(args.type, field, value, fields);
      if (refusal) throw new Error(`${field}: ${refusal}`);
    }
    const store = getSceneStore()!;
    const root = ctx.viewer.currentModelRoot, openId = ctx.viewer.documentOpenId;
    await ctx.viewer.features?.ensureForComponentTypes?.([args.type]);
    await store.withTransaction(`Add ${args.type}`, async () => {
      if (ctx.isCurrent?.() === false || ctx.viewer.currentModelRoot !== root
        || ctx.viewer.documentOpenId !== openId || getSceneStore() !== store
        || ctx.viewer.modes?.activeMode !== ctx.mode) throw new Error('Document changed');
      const admission = addRootComponent.enabled(ctx, args);
      if (admission !== true) throw new Error(admission.reason);
      for (const [field, value] of entries) {
        await store.applyOp({ id: freshOpId(), ts: Date.now(), schemaV: 1,
          kind: 'setRootComponentField', component: args.type as RootComponentType, field, value,
          prev: undefined, componentWasAbsent: true });
      }
    });
    return { path: args.path, type: args.type, applied: fields };
  },
  recordedArgs(stored, result) {
    return { ...stored, props: JSON.stringify((result as { applied: unknown }).applied) };
  },
};
