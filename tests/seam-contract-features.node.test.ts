// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2673 F5 — contract test of the seam `features` (profile in tests/fixtures/seam-surface.json).
 *
 * `viewer.features.define(def)` declares an on-demand feature; a trigger of its kind
 * (`component:<type>` here) imports and activates the body. A fake plugin is the owner: it
 * defines the feature in its `init`. Profile behaviour checked: both fakes of a kind activate; a
 * definition made after the trigger fired misses it and the next trigger activates it.
 * Order (plan-2674 D3): declaration order — a trigger visits its features in the order of the
 * first define of each id, a re-define (owner off/on) keeps that place (an importOnly suppression removes
 * the definition, so its next define comes last); that is the rule for any
 * define call, fakes and late declarations included. That the generated boot indices produce the
 * recorded hand order is proven separately (tests/feature-index-order.node.test.ts).
 * Final disposal withdraws definitions captured during synchronous plugin init (plan-2692).
 * User deactivation withdraws definitions temporarily and restores their original place (plan-2695 P4).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contract, createSeamHost, runSeamMatrix, type SeamCells, type SeamHost, type SeamProfile, SEAM_FAKE_OWNERS } from './helpers/seam-harness';
import { FeatureLoader, type FeatureBody, type FeatureDefinition } from '../src/core/rv-feature-loader';
import { clearAllProblems, getProblem } from '../src/core/hmi/problems-store';
import { importFormatRegistry } from '../src/core/import/rv-import-formats';
import { exportProviderRegistry } from '../src/core/export/rv-export-provider';

const TYPE = 'SeamFakeType';
const featureId = (key: string) => `seam-feature-${key}`;

interface Ctx { host: SeamHost; loader: FeatureLoader; log: string[]; called: string[]; visited: string[]; gate: Promise<void> | null; loadStarted: (() => void) | null }

const PROFILE: SeamProfile<Ctx> = {
  seam: 'features',
  setup(host) {
    const loader = new FeatureLoader(host.viewer);
    host.internals.features = loader;
    const ctx: Ctx = { host, loader, log: [], called: [], visited: [], gate: null, loadStarted: null };
    // The order a trigger visits its features (ensure runs for active ones too, so a second call
    // point still shows the order after the first one activated everything).
    const ensure = loader.ensure.bind(loader);
    loader.ensure = (id, trigger, isCurrent) => { ctx.visited.push(id); return ensure(id, trigger, isCurrent); };
    return ctx;
  },
  register(ctx, plugin, key) {
    plugin.viewer.features.define({
      id: featureId(key), label: key, activation: [`component:${TYPE}`], origin: 'community',
      load: async (): Promise<FeatureBody> => {
        ctx.loadStarted?.();
        if (ctx.gate) await ctx.gate;
        return { activate: () => { ctx.log.push(key); } };
      },
    });
  },
  async callPoint(ctx) {
    const before = ctx.log.length;
    ctx.visited = [];
    await ctx.loader.ensureForComponentTypes([TYPE]);
    ctx.called = ctx.log.slice(before);
  },
  held: (ctx) => ['a', 'b'].filter((k) => ctx.loader.isDeclared(featureId(k))),
  // Visit order of the last call point, restricted to features that are active afterwards.
  called: (ctx) => ctx.visited.map((id) => id.slice(featureId('').length)).filter((k) => ctx.loader.isActive(featureId(k))),
  // Rule: declaration order, whatever sort value a registration carries.
  expectedOrder: (regs) => regs.map((r) => r.key),
  async late(ctx, key) {
    // Steckbrief: a definition after the trigger fired misses it; the next trigger activates it.
    contract(!ctx.log.includes(key), `late feature '${key}' was activated by a trigger that fired before its definition`);
    await PROFILE.callPoint(ctx);
    contract(ctx.called.includes(key), `late feature '${key}' was not activated by the next trigger`);
  },
  deferredImport: (host, ctx) => deferredImport(host, ctx, 'remove'),
};

async function deferredImport(host: SeamHost, ctx: Ctx, action: 'disable' | 'remove'): Promise<void> {
  let open!: () => void;
  let started!: () => void;
  const importing = new Promise<void>((resolve) => { started = resolve; });
  ctx.loadStarted = started;
  ctx.gate = new Promise<void>((resolve) => { open = resolve; });
  host.install(SEAM_FAKE_OWNERS.a, (viewer, context, self) => {
    PROFILE.register(ctx, { viewer, context, self }, 'a', 100);
  });
  const pending = ctx.loader.ensure(featureId('a'), `component:${TYPE}`);
  await importing;
  contract(ctx.loader.isDeclared(featureId('a')) && !ctx.log.includes('a'), 'deferred import did not start with a registered, inactive feature');
  host[action](SEAM_FAKE_OWNERS.a);
  open();
  await pending.catch(() => { /* a refused activation is fine */ });
  contract(!ctx.log.includes('a'), `an import that resolved after owner ${action} still activated the body`, 'deferred-import:owner-activated');
}

const CELLS: SeamCells = {
  'two-fakes': 'check',
  'late-registration': 'check',
  'release-on-disable': 'check',
  'release-on-model-clear': { na: 'a definition is installation-scoped: activated code stays across documents by design (plan-652); model-scoped state belongs to the plugins the body registers (plugins 4)' },
  'release-on-dispose': 'check',
  order: 'check',
  'deferred-import': 'check',
};

beforeEach(() => {
  clearAllProblems();
  for (const m of ['info', 'debug', 'warn'] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); });

describe('seam features (plan-2673, plugins 9, 10 and 11, tier-boundary 7)', () => {
  it.each([false, true])('a declined activation stays declared and retries (async=%s, plan-2695 D9)', async (asyncBody) => {
    const host = createSeamHost();
    try {
      const { loader } = PROFILE.setup(host);
      let enabled = false;
      const activate = vi.fn(() => {
        const result: void | false = enabled ? undefined : false;
        return asyncBody ? Promise.resolve(result) : result;
      });
      loader.define({ id: 'declined', label: 'Declined', origin: 'core', activation: ['mode:des'],
        load: async () => ({ activate }) });
      await loader.ensureForMode('des');
      expect(loader.isActive('declined')).toBe(false);
      expect(getProblem('feature-load-failed:declined')).toBeUndefined();
      expect(loader.statuses()).toContainEqual(expect.objectContaining({ id: 'declined', state: 'declared', error: undefined }));
      expect(loader.hasActivationsInFlight()).toBe(false);
      enabled = true;
      await loader.ensureForMode('des');
      expect(activate).toHaveBeenCalledTimes(2);
      expect(loader.isActive('declined')).toBe(true);
      await loader.ensureForMode('des');
      expect(activate).toHaveBeenCalledTimes(2);
    } finally { host.dispose(); }
  });

  it('a body without a return value still activates once (plan-2695 D9)', async () => {
    const host = createSeamHost();
    try {
      const { loader } = PROFILE.setup(host);
      const activate = vi.fn(() => {});
      loader.define({ id: 'void-body', label: 'Void', origin: 'core', activation: ['mode:des'], load: async () => ({ activate }) });
      await loader.ensureForMode('des');
      await loader.ensureForMode('des');
      expect(loader.isActive('void-body')).toBe(true);
      expect(activate).toHaveBeenCalledOnce();
    } finally { host.dispose(); }
  });

  it('declining an export activation discards staged providers and retries (plan-2695 D9)', async () => {
    const host = createSeamHost();
    const id = 'declined-export';
    try {
      const { loader } = PROFILE.setup(host);
      let enabled = false;
      const activate = vi.fn<FeatureBody['activate']>((_viewer, context) => {
        context!.registerExportProvider({ id, label: 'Declined export', order: 10, modes: () => [],
          run: async () => ({ bytes: new Uint8Array(), fileName: 'declined', mime: 'text/plain', stats: {} }) });
        if (!enabled) return false as const;
      });
      loader.define({ id, label: id, origin: 'core', activation: ['command:export.declined'],
        exports: [{ id, label: id, order: 10 }], load: async () => ({ activate }) });
      await loader.ensure(id, 'command:export.declined');
      expect(loader.isActive(id)).toBe(false);
      expect(exportProviderRegistry.get(id)).toBeUndefined();
      enabled = true;
      await loader.ensure(id, 'command:export.declined');
      expect(activate).toHaveBeenCalledTimes(2);
      expect(loader.isActive(id)).toBe(true);
      expect(exportProviderRegistry.get(id)).toBeDefined();
    } finally { exportProviderRegistry.removeOwner(id); host.dispose(); }
  });

  it('importOnly reads kill-switches at define; switching on needs another define and features without opt-in stay on demand', async () => {
    const id = featureId('import-switch');
    const key = 'rv.import.seam-fake';
    let value = 'off';
    vi.stubGlobal('localStorage', { getItem: (name: string) => name === key ? value : null });
    const host = createSeamHost();
    try {
      const { loader } = PROFILE.setup(host);
      const load = vi.fn(async (): Promise<FeatureBody> => ({ activate() {} }));
      const def: FeatureDefinition = {
        id, label: 'Seam import', origin: 'community', activation: ['command:import.open'],
        importOnly: true,
        importFormats: [{ id: 'seam-fake', label: 'Seam fake', extensions: ['seam'], killSwitch: { key, off: ['off', 'false', '0'] } }],
        exports: [{ id: 'seam-fake-export', label: 'Seam fake export', order: 10 }],
        load,
      };
      host.install('seam-fake-import-owner', viewer => viewer.features.define(def));
      expect(loader.isOnDemand(id)).toBe(false);
      expect(importFormatRegistry.raw().some(([owner]) => owner === id)).toBe(false);
      expect(exportProviderRegistry.owners.has(id)).toBe(false);

      value = 'on';
      await loader.ensureForTrigger('command:import.open');
      expect(loader.isOnDemand(id)).toBe(false);
      expect(importFormatRegistry.raw().some(([owner]) => owner === id)).toBe(false);
      expect(exportProviderRegistry.owners.has(id)).toBe(false);
      expect(load).not.toHaveBeenCalled();

      host.viewer.features.define(def);
      expect(loader.isOnDemand(id)).toBe(true);
      expect(importFormatRegistry.raw()).toContainEqual([id, def.importFormats]);
      expect(exportProviderRegistry.owners.get(id)?.entries).toEqual(def.exports);
      await loader.ensureForTrigger('command:import.open');
      expect(load).toHaveBeenCalledOnce();

      value = 'off';
      host.viewer.features.define(def);
      expect(loader.isDeclared(id)).toBe(false);
      expect(loader.isOnDemand(id)).toBe(false);
      expect(importFormatRegistry.raw().some(([owner]) => owner === id)).toBe(false);
      expect(exportProviderRegistry.owners.has(id)).toBe(false);

      const { importOnly: _importOnly, ...withoutOptIn } = def;
      host.viewer.features.define(withoutOptIn);
      expect(loader.isOnDemand(id)).toBe(true);
      expect(importFormatRegistry.raw()).toContainEqual([id, def.importFormats]);
      expect(exportProviderRegistry.owners.get(id)?.entries).toEqual(def.exports);
    } finally {
      importFormatRegistry.removeOwner(id);
      exportProviderRegistry.removeOwner(id);
      host.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('only released fakes participate, in declaration order across owner withdrawal and release', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', ['open']);
    const host = createSeamHost();
    try {
      const ctx = PROFILE.setup(host);
      const fake = (key: string, gate: string): FeatureDefinition => ({
        id: featureId(key), label: key, origin: 'community', gate, activation: [`component:${TYPE}`],
        load: async () => ({ activate: () => { ctx.log.push(key); } }),
      });
      host.install(SEAM_FAKE_OWNERS.a, viewer => viewer.features.define(fake('a', 'closed')));
      host.install(SEAM_FAKE_OWNERS.b, viewer => viewer.features.define(fake('b', 'open')));
      await PROFILE.callPoint(ctx);
      expect(ctx.visited).toEqual([featureId('b')]);
      expect(ctx.log).toEqual(['b']);
      host.remove(SEAM_FAKE_OWNERS.a);
      host.install(SEAM_FAKE_OWNERS.a, viewer => viewer.features.define(fake('a', 'open')));
      host.disable(SEAM_FAKE_OWNERS.b);
      expect(ctx.loader.isDeclared(featureId('b'))).toBe(false);
      host.enable(SEAM_FAKE_OWNERS.b);
      await PROFILE.callPoint(ctx);
      expect(ctx.visited).toEqual([featureId('b'), featureId('a')]);
      host.remove(SEAM_FAKE_OWNERS.b);
      await PROFILE.callPoint(ctx);
      expect(ctx.visited).toEqual([featureId('a')]);
    } finally {
      host.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('retains the startup status when the first importOnly define is suppressed', async () => {
    const id = featureId('startup-import-switch');
    const key = 'rv.import.seam-startup-fake';
    vi.stubGlobal('localStorage', { getItem: (name: string) => name === key ? 'off' : null });
    const host = createSeamHost();
    try {
      const { loader } = PROFILE.setup(host);
      const load = vi.fn(async (): Promise<FeatureBody> => ({ activate() {} }));
      await loader.recordStartup(id, async () => {
        const startup = loader.statuses();
        host.install('seam-fake-startup-import-owner', viewer => viewer.features.define({
          id, label: 'Seam startup import', origin: 'community', activation: ['command:import.open'],
          importOnly: true,
          importFormats: [{ id: 'seam-startup-fake', label: 'Seam startup fake', extensions: ['seam'], killSwitch: { key, off: ['off', 'false', '0'] } }],
          exports: [{ id: 'seam-startup-fake-export', label: 'Seam startup fake export', order: 10 }],
          load,
        }));
        expect(loader.statuses()).toBe(startup);
      });
      expect(loader.isDeclared(id)).toBe(true);
      expect(loader.isOnDemand(id)).toBe(false);
      expect(loader.statuses()).toContainEqual(expect.objectContaining({ id, trigger: 'startup' }));
      expect(importFormatRegistry.raw().some(([owner]) => owner === id)).toBe(false);
      expect(exportProviderRegistry.owners.has(id)).toBe(false);
      await loader.ensureForTrigger('command:import.open');
      expect(load).not.toHaveBeenCalled();
    } finally {
      importFormatRegistry.removeOwner(id);
      exportProviderRegistry.removeOwner(id);
      host.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('deferred import: disabling the owner during load also prevents activation', async () => {
    const disabled = { ...PROFILE, deferredImport: (host: SeamHost, ctx: Ctx) => deferredImport(host, ctx, 'disable') };
    const result = await runSeamMatrix(disabled, CELLS);
    expect(result['deferred-import'].status, result['deferred-import'].detail).toBe('ok');
  }, 60_000);
  it('order rule (9.5c): a late declaration goes last, a re-define keeps its place', async () => {
    // A bare viewer object is enough: the bodies below only record their activation.
    const loader = new FeatureLoader({} as ConstructorParameters<typeof FeatureLoader>[0]);
    const visited: string[] = [];
    const ensure = loader.ensure.bind(loader);
    loader.ensure = (id, trigger, isCurrent) => { visited.push(id); return ensure(id, trigger, isCurrent); };
    const activated: string[] = [];
    const def = (id: string, types: string[]) => loader.define({
      id, label: id, origin: 'community', activation: types.map((t) => `component:${t}` as const),
      load: async (): Promise<FeatureBody> => ({ activate: () => { activated.push(id); } }),
    });
    def('c', [TYPE]); def('a', [TYPE, 'Other']); def('b', ['Other', TYPE]);
    await loader.ensureForComponentTypes([TYPE]);
    expect(activated).toEqual(['c', 'a', 'b']);
    def('late', [TYPE]);
    def('a', [TYPE]); // re-define: keeps its place
    visited.length = 0;
    await loader.ensureForComponentTypes([TYPE]);
    expect(visited).toEqual(['c', 'a', 'b', 'late']);
    expect(activated).toEqual(['c', 'a', 'b', 'late']);
    // Several component types in one call: type by type in the order given, each in declaration order.
    visited.length = 0;
    await loader.ensureForComponentTypes(['Other', TYPE]);
    expect(visited).toEqual(['b', 'c', 'a', 'late']);
  });
  let results: Awaited<ReturnType<typeof runSeamMatrix>>;
  it('runs the matrix', async () => { results = await runSeamMatrix(PROFILE, CELLS); }, 60_000);
  for (const c of Object.keys(CELLS) as (keyof SeamCells)[]) {
    it(`${c}: ${JSON.stringify(CELLS[c])}`, () => {
      const r = results[c];
      expect(r.status, r.detail).not.toBe('failed');
      const cell = CELLS[c];
      expect(r.status).toBe(cell === 'check' ? 'ok' : 'gap' in cell ? 'gap-open' : 'na');
    });
  }
});
