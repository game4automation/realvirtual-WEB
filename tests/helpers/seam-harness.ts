// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Seam harness — the generic contract test of a seam (plan-2673, plan-2598 §5 / 2.4a).
 *
 * A seam is a registration point plugins or features dock onto. Its profile in
 * `tests/fixtures/seam-surface.json` states the lifecycle; this harness proves it with fake
 * plugins on a REAL plugin host:
 *
 *   two-fakes            two fakes of the same kind both reach the call point
 *   late-registration    a registration after the call point behaves as the profile says
 *   release-on-disable   setPluginUserEnabled(owner, false) releases A's entries and preserves B
 *   release-on-model-clear  the host's model clear releases them (onModelCleared run + 'model-cleared')
 *   release-on-dispose   removePlugin(owner) (calls plugin.dispose) releases A and preserves B
 *   order                the call order follows the profile's rule, with swapped registration order
 *                        and, for ties, a plugin switched off and on keeps its place
 *   deferred-import      (async seams) an import that resolves after the owner is gone registers nothing
 *
 * The fakes are NAIVE: they register in `init` and never release anything themselves, so a
 * release that happens is the seam's (release by owner, plugins 4 / ui-surfaces 6).
 *
 * Every case is one cell: `'check'`, a known gap `{ gap: '<case>', violation: '<assertion>' }` (listed in knownGaps[] of the
 * fixture; the cell asserts that today's behaviour still deviates and reports "gap closed, remove
 * the entry" once it no longer does) or `{ na: '<reason>' }`.
 *
 * The host is `createCoreViewer()` (tests/helpers/core-toggle-viewer.ts) with a real EventEmitter
 * and a real `PluginContextImpl` (`forPlugin`), as in des-boot-snap-readiness.node.test.ts. An
 * error logged while a fake's `init` runs fails the case (plan-2673 D7). The viewer-wide
 * `RVViewer.dispose()` needs a renderer and is not part of the harness; it calls the same
 * per-plugin dispose step that removePlugin does.
 */

import { vi } from 'vitest';
import { createCoreViewer, loadResult } from './core-toggle-viewer';
import { EventEmitter } from '../../src/core/rv-events';
import { PluginContextImpl, type PluginContext } from '../../src/core/rv-plugin-context';
import type { RVViewerPlugin } from '../../src/core/rv-plugin';
import type { RVViewer } from '../../src/core/rv-viewer';
import SEAM_SURFACE from '../fixtures/seam-surface.json';

/** Thrown by the harness assertions: a seam that breaks its profile (not a test bug). */
export class ContractViolation extends Error {
  constructor(message: string, readonly violation?: string) { super(message); }
}

/** Only explicitly tagged contract assertions can match a gap cell's expected violation. */
export function contract(ok: boolean, message: string, violation?: string): void {
  if (!ok) throw new ContractViolation(message, violation);
}

export const SEAM_CASES = [
  'two-fakes', 'late-registration', 'release-on-disable', 'release-on-model-clear', 'release-on-dispose', 'order', 'deferred-import',
] as const;
export type SeamCase = typeof SEAM_CASES[number];
export type Cell = 'check' | { gap: string; violation: string } | { na: string };
export type SeamCells = Record<SeamCase, Cell>;

export interface SeamHost {
  readonly viewer: RVViewer;
  readonly internals: Record<string, unknown>;
  /** Registers a naive fake plugin whose init calls `onInit`; returns it. */
  install(id: string, onInit: (viewer: RVViewer, context: PluginContext, self: RVViewerPlugin) => void, extra?: Partial<RVViewerPlugin>): RVViewerPlugin;
  /** Delivers a model to every eligible plugin (so a model clear reaches them). */
  load(): Promise<void>;
  /** The host's model clear: onModelCleared per plugin, then 'model-cleared'. */
  clearModel(): void;
  disable(id: string): void;
  enable(id: string): void;
  remove(id: string): void;
  /** console.error calls while the host ran (init errors land here). */
  readonly errors: unknown[][];
  dispose(): void;
}

/** A plugin host on a real viewer prototype, real events and real plugin contexts. */
export function createSeamHost(): SeamHost {
  const h = createCoreViewer();
  const events = new EventEmitter();
  const errors: unknown[][] = [];
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args); });
  Object.assign(h.internals, {
    on: events.on.bind(events),
    once: events.once.bind(events),
    emit: events.emit.bind(events),
    whenSceneReady: () => Promise.resolve(),
    markRenderDirty() {},
  });
  h.internals._pluginContext = new PluginContextImpl(h.viewer);
  return {
    viewer: h.viewer,
    internals: h.internals,
    install(id, onInit, extra = {}) {
      const plugin: RVViewerPlugin = {
        id,
        init(viewer: RVViewer, context?: PluginContext) { onInit(viewer, context!, plugin); },
        // Present so the host delivers the model and the model clear reaches the fake.
        onModelLoaded() {},
        onModelCleared() {},
        ...extra,
      } as RVViewerPlugin;
      const before = errors.length;
      h.viewer.use(plugin);
      if (errors.length !== before) throw new Error(`fake '${id}' logged an error during registration: ${JSON.stringify(errors.slice(before).map(String))}`);
      return plugin;
    },
    load: () => h.load(loadResult()),
    clearModel() {
      h.clear();
      events.emit('model-cleared', undefined as never);
    },
    disable: (id) => h.viewer.setPluginUserEnabled(id, false),
    enable: (id) => h.viewer.setPluginUserEnabled(id, true),
    remove: (id) => { h.viewer.removePlugin(id); },
    errors,
    dispose: () => spy.mockRestore(),
  };
}

/** One registration of the order case: entry key and its sort value. */
export interface Registration { key: string; order: number }

/** How one seam is exercised. `C` is the per-case state `setup` builds. */
export interface SeamProfile<C> {
  /** Seam id in seam-surface.json. */
  readonly seam: string;
  /** Variant label when one seam has several entry paths (e.g. declared vs context slots). */
  readonly variant?: string;
  setup(host: SeamHost): C;
  /** Registers entry `key` with sort value `order`; runs inside the fake plugin's init. */
  register(ctx: C, plugin: { viewer: RVViewer; context: PluginContext; self: RVViewerPlugin }, key: string, order: number): void;
  /** Fires the seam's call point (snapshot, trigger, list). */
  callPoint(ctx: C): Promise<void> | void;
  /** Entry keys the seam holds right now. */
  held(ctx: C): string[];
  /** Keys in the order of the last call point; defaults to held(). */
  called?(ctx: C): string[];
  /** Expected call order under the profile's rule; required unless the order cell is a gap or n/a. */
  expectedOrder?(regs: readonly Registration[]): string[];
  /** For a gap on order: today's order (documented behaviour), asserted while the gap is open. */
  todayOrder?(regs: readonly Registration[]): string[];
  /** Late registration: the key registered after the call point; asserts the profile's statement. */
  late(ctx: C, key: string): Promise<void> | void;
  /** Async seams: the deferred-import scenario (owner gone before the import resolves). */
  deferredImport?(host: SeamHost, ctx: C): Promise<void>;
}

export interface CellResult { status: 'ok' | 'gap-open' | 'na' | 'failed'; detail?: string }

interface Fixture { seams: { id: string; orderRule?: string | null }[]; knownGaps: { seam: string; case: string }[] }
const FIXTURE = SEAM_SURFACE as unknown as Fixture;

/** The profile row and its gaps from the fixture, or the given override (self-test). */
export function seamRow(seam: string, fixture: Fixture = FIXTURE): { orderRule: string | null; gaps: Set<string> } {
  const row = fixture.seams.find((s) => s.id === seam);
  return { orderRule: row?.orderRule ?? null, gaps: new Set(fixture.knownGaps.filter((g) => g.seam === seam).map((g) => g.case)) };
}

const OWNER_A = 'seam-fake-a', OWNER_B = 'seam-fake-b';

async function withHost<C>(profile: SeamProfile<C>, body: (host: SeamHost, ctx: C) => Promise<void>): Promise<void> {
  const host = createSeamHost();
  try {
    let ctx: C;
    try { ctx = profile.setup(host); }
    catch (error) { throw new Error(`seam setup failed: ${error instanceof Error ? error.message : String(error)}`); }
    await body(host, ctx);
  } finally {
    host.dispose();
  }
}

function installFake<C>(profile: SeamProfile<C>, host: SeamHost, ctx: C, id: string, key: string, order: number): RVViewerPlugin {
  return host.install(id, (viewer, context, self) => profile.register(ctx, { viewer, context, self }, key, order));
}

const calledOf = <C>(p: SeamProfile<C>, ctx: C): string[] => (p.called ? p.called(ctx) : p.held(ctx));
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** The standard check of one case; throws ContractViolation when the seam breaks its profile. */
async function runCase<C>(profile: SeamProfile<C>, c: SeamCase, orderRule: string | null): Promise<void> {
  const release = (act: (host: SeamHost) => void, what: string, preserveOther = true) => withHost(profile, async (host, ctx) => {
    installFake(profile, host, ctx, OWNER_A, 'a', 100);
    installFake(profile, host, ctx, OWNER_B, 'b', 100);
    await host.load();
    await profile.callPoint(ctx);
    contract(profile.held(ctx).includes('a'), `${what}: entry 'a' was not registered`);
    contract(profile.held(ctx).includes('b'), `${what}: entry 'b' was not registered`);
    act(host);
    await profile.callPoint(ctx);
    if (preserveOther) contract(profile.held(ctx).includes('b'), `${what}: entry 'b' of the other owner was lost`);
    contract(!profile.held(ctx).includes('a'), `${what}: entry 'a' of the owner is still registered`, `${c}:owner-retained`);
  });
  switch (c) {
    case 'two-fakes':
      return withHost(profile, async (host, ctx) => {
        installFake(profile, host, ctx, OWNER_A, 'a', 100);
        installFake(profile, host, ctx, OWNER_B, 'b', 100);
        await profile.callPoint(ctx);
        const got = calledOf(profile, ctx);
        contract(got.includes('a') && got.includes('b'), `two fakes of the same kind: call point reached ${JSON.stringify(got)}`);
      });
    case 'late-registration':
      return withHost(profile, async (host, ctx) => {
        installFake(profile, host, ctx, OWNER_A, 'a', 100);
        await profile.callPoint(ctx);
        installFake(profile, host, ctx, OWNER_B, 'b', 100);
        await profile.late(ctx, 'b');
      });
    case 'release-on-disable':
      return release((host) => host.disable(OWNER_A), 'deactivation');
    case 'release-on-model-clear':
      return release((host) => host.clearModel(), 'model clear', false);
    case 'release-on-dispose':
      return release((host) => host.remove(OWNER_A), 'removePlugin (dispose)');
    case 'order': {
      contract(orderRule !== null, 'the profile states no order rule (orderRule is null)', 'order:rule-unstated');
      const expected = profile.expectedOrder;
      contract(!!expected, `orderRule '${orderRule}' but the profile has no expectedOrder`);
      for (const regs of orderScenarios()) {
        await withHost(profile, async (host, ctx) => {
          regs.forEach((r) => installFake(profile, host, ctx, `seam-fake-${r.key}`, r.key, r.order));
          await profile.callPoint(ctx);
          const want = expected!(regs);
          contract(same(calledOf(profile, ctx), want), `order: registered ${JSON.stringify(regs)}, called ${JSON.stringify(calledOf(profile, ctx))}, rule '${orderRule}' wants ${JSON.stringify(want)}`);
          // A plugin switched off and on returns to its own place.
          host.disable(`seam-fake-${regs[0].key}`);
          host.enable(`seam-fake-${regs[0].key}`);
          await profile.callPoint(ctx);
          contract(same(calledOf(profile, ctx), want), `order after off/on of '${regs[0].key}': ${JSON.stringify(calledOf(profile, ctx))}, wants ${JSON.stringify(want)}`);
        });
      }
      return;
    }
    case 'deferred-import':
      contract(!!profile.deferredImport, 'the profile has no deferred-import scenario');
      return withHost(profile, (host, ctx) => profile.deferredImport!(host, ctx));
  }
}

/** Registration orders the order case runs: ties both ways round, and an order that beats registration. */
export function orderScenarios(): Registration[][] {
  return [
    [{ key: 'a', order: 100 }, { key: 'b', order: 100 }],
    [{ key: 'b', order: 100 }, { key: 'a', order: 100 }],
    [{ key: 'a', order: 100 }, { key: 'b', order: 50 }],
  ];
}

/** Today's call order for an order gap (rule unstated): asserted so a silent change is seen. */
async function runTodayOrder<C>(profile: SeamProfile<C>): Promise<void> {
  for (const regs of orderScenarios()) {
    await withHost(profile, async (host, ctx) => {
      regs.forEach((r) => installFake(profile, host, ctx, `seam-fake-${r.key}`, r.key, r.order));
      await profile.callPoint(ctx);
      const got = calledOf(profile, ctx);
      contract(got.includes('a') && got.includes('b'), 'order gap: both fakes must reach the call point');
      const want = profile.todayOrder?.(regs);
      // Not a ContractViolation: a changed today-behaviour must fail loudly, never pass as "gap open".
      if (want && !same(got, want)) {
        throw new Error(`order gap: today's behaviour changed (registered ${JSON.stringify(regs)}, called ${JSON.stringify(calledOf(profile, ctx))}, documented ${JSON.stringify(want)}); state the rule or update the gap`);
      }
    });
  }
}

/**
 * Runs every cell of a seam. A gap cell is 'gap-open' only when the standard check throws
 * the cell's exact tagged ContractViolation; setup, init and precondition errors always fail.
 * It is 'failed' with "gap closed" once the check passes, and 'failed' when the
 * gap is not listed in knownGaps[]. Any other error is 'failed'.
 */
export async function runSeamMatrix<C>(profile: SeamProfile<C>, cells: SeamCells, fixture: Fixture = FIXTURE): Promise<Record<SeamCase, CellResult>> {
  const row = seamRow(profile.seam, fixture);
  const out = {} as Record<SeamCase, CellResult>;
  for (const c of SEAM_CASES) {
    const cell = cells[c];
    if (typeof cell === 'object' && 'na' in cell) { out[c] = { status: 'na', detail: cell.na }; continue; }
    try {
      if (cell === 'check') {
        await runCase(profile, c, row.orderRule);
        out[c] = { status: 'ok' };
        continue;
      }
      if (!row.gaps.has(cell.gap)) { out[c] = { status: 'failed', detail: `gap '${cell.gap}' is not listed in knownGaps[] of seam ${profile.seam}` }; continue; }
      if (c === 'order') await runTodayOrder(profile);
      try {
        await runCase(profile, c, row.orderRule);
      } catch (error) {
        if (error instanceof ContractViolation && error.violation !== undefined && error.violation === cell.violation) {
          out[c] = { status: 'gap-open', detail: error.message }; continue;
        }
        throw error;
      }
      out[c] = { status: 'failed', detail: `known gap ${profile.seam}/${cell.gap} closed: the ${c} check passes, remove the entry from knownGaps[] of tests/fixtures/seam-surface.json` };
    } catch (error) {
      out[c] = { status: 'failed', detail: error instanceof Error ? error.message : String(error) };
    }
  }
  return out;
}

/** Fake owner ids the harness uses (for profiles that look owners up). */
export const SEAM_FAKE_OWNERS = { a: OWNER_A, b: OWNER_B } as const;
