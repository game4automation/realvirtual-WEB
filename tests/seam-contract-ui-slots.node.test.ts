// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2673 F5 — contract test of the seam `ui-slots` (profile in tests/fixtures/seam-surface.json).
 *
 * Two entry paths, two matrices on the real plugin host (tests/helpers/seam-harness.ts):
 *  - declared: `plugin.slots`, registered by `use()` and released by owner id on deactivation and
 *    removePlugin; the call order is contract-ui-surfaces 3 (order, ties by registration, own place
 *    after off/on). Model clear is n/a: declared slots are plugin chrome, not built for a model.
 *  - context: `ctx.registerUISlots(slots)` (key `<id>:ui`), documented as model-scoped; today it is
 *    released only through its disposer — known gap 'context-release-on-disable' (plan-2598 2.1).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentType } from 'react';
import {
  contract, runSeamMatrix, type Registration, type SeamCells, type SeamHost, type SeamProfile,
} from './helpers/seam-harness';
import type { UISlotEntry, UISlotProps } from '../src/core/rv-ui-plugin';
import type { UIPluginRegistry } from '../src/core/rv-ui-registry';

const Card = (() => null) as unknown as ComponentType<UISlotProps>;
const SLOT = 'kpi-bar' as const;

interface Ctx { registry: UIPluginRegistry; notified: number; notifiedAtCall: number; versionAtCall: number }

const entry = (key: string, order: number): UISlotEntry => ({ slot: SLOT, component: Card, order, label: key });

/** contract-ui-surfaces 3: `order` sorts (lower first), ties keep registration order. */
const uiSurfaces3 = (regs: readonly Registration[]): string[] =>
  regs.map((r, i) => ({ ...r, i })).sort((x, y) => x.order - y.order || x.i - y.i).map((r) => r.key);

function profile(variant: 'declared' | 'context'): SeamProfile<Ctx> {
  return {
    seam: 'ui-slots',
    variant,
    setup(host: SeamHost): Ctx {
      const registry = host.viewer.uiRegistry;
      const ctx: Ctx = { registry, notified: 0, notifiedAtCall: 0, versionAtCall: 0 };
      registry.subscribe(() => { ctx.notified++; });
      return ctx;
    },
    register(_ctx, plugin, key, order) {
      if (variant === 'declared') (plugin.self as { slots?: UISlotEntry[] }).slots = [entry(key, order)];
      else plugin.context.registerUISlots([entry(key, order)]);
    },
    callPoint(ctx) {
      ctx.versionAtCall = ctx.registry.getSnapshot();
      ctx.notifiedAtCall = ctx.notified;
    },
    held: (ctx) => ctx.registry.getSlotComponents(SLOT).map((e) => e.label ?? '?'),
    expectedOrder: uiSurfaces3,
    late(ctx, key) {
      contract(ctx.registry.getSnapshot() > ctx.versionAtCall, 'a late slot did not advance the registry snapshot');
      contract(ctx.notified > ctx.notifiedAtCall, 'subscribers were not notified of the late registration');
      contract(ctx.registry.getSlotComponents(SLOT).some((e) => e.label === key), `late slot '${key}' is not in the next snapshot`);
    },
  };
}

const NA_SYNC = { na: 'slot registration is synchronous; nothing is imported' };

const DECLARED: SeamCells = {
  'two-fakes': 'check',
  'late-registration': 'check',
  'release-on-disable': 'check',
  'release-on-model-clear': { na: 'declared slots are plugin chrome registered with the plugin, not built for a model (ui-surfaces 6: deactivation and dispose)' },
  'release-on-dispose': 'check',
  order: 'check',
  'deferred-import': NA_SYNC,
};

const CONTEXT: SeamCells = {
  'two-fakes': 'check',
  'late-registration': 'check',
  'release-on-disable': { gap: 'context-release-on-disable', violation: 'release-on-disable:owner-retained' },
  'release-on-model-clear': { gap: 'context-release-on-disable', violation: 'release-on-model-clear:owner-retained' },
  'release-on-dispose': { gap: 'context-release-on-disable', violation: 'release-on-dispose:owner-retained' },
  order: 'check',
  'deferred-import': NA_SYNC,
};

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('seam ui-slots (plan-2673, contract-ui-surfaces 3 and 6, plugins 4)', () => {
  it('late registration fails if snapshot and entries update without notifying subscribers again', async () => {
    const { createSeamHost } = await import('./helpers/seam-harness');
    const host = createSeamHost();
    try {
      const p = profile('declared');
      const ctx = p.setup(host);
      ctx.registry.register({ id: 'first', slots: [entry('a', 100)] });
      p.callPoint(ctx);
      expect(ctx.notifiedAtCall).toBeGreaterThan(0);
      ctx.registry.register({ id: 'late', slots: [entry('b', 100)] });
      expect(() => p.late(ctx, 'b')).not.toThrow();
      // Mutation: preserve the first notification count, suppress only the late notification.
      ctx.notified = ctx.notifiedAtCall;
      expect(() => p.late(ctx, 'b')).toThrow('subscribers were not notified of the late registration');
    } finally { host.dispose(); }
  });
  for (const [variant, cells] of [['declared', DECLARED], ['context', CONTEXT]] as const) {
    describe(`${variant} slots`, () => {
      let results: Awaited<ReturnType<typeof runSeamMatrix>>;
      it('runs the matrix', async () => { results = await runSeamMatrix(profile(variant), cells); }, 60_000);
      for (const c of Object.keys(cells) as (keyof SeamCells)[]) {
        it(`${c}: ${JSON.stringify(cells[c])}`, () => {
          const r = results[c];
          expect(r.status, r.detail).not.toBe('failed');
          const cell = cells[c];
          expect(r.status).toBe(cell === 'check' ? 'ok' : 'gap' in cell ? 'gap-open' : 'na');
        });
      }
    });
  }

  it("known gap 'context-release-on-disable': the context slots stay after deactivation, the declared ones go", async () => {
    // The finding in the code (rv-plugin-context.ts registerUISlots keys `<id>:ui`; the host
    // unregisters only `<id>`), shown directly so the gap text stays honest.
    const { createSeamHost } = await import('./helpers/seam-harness');
    const host = createSeamHost();
    try {
      host.install('seam-fake-both', (_v, context, self) => {
        (self as { slots?: UISlotEntry[] }).slots = [entry('declared', 100)];
        context.registerUISlots([entry('context', 100)]);
      });
      host.disable('seam-fake-both');
      expect(host.viewer.uiRegistry.getSlotComponents(SLOT).map((e) => e.label)).toEqual(['context']);
    } finally {
      host.dispose();
    }
  });
});
