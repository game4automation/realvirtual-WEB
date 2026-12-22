// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2700 P1 / contract-plugins 11: seam dev-menu-sections on the seam harness.
 *
 * The fakes register with `{ id, events: context.events }` as owner and never
 * release anything themselves; activation re-registers (like a real dev tool
 * would), so the registry must restore the original place (contract-ui-surfaces 3).
 * Model clear is n/a: a dev section is installation-scoped presentation.
 * The deferred-import cell proves that a `load()` settling after the owner was
 * removed yields nothing to render.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { ComponentType } from 'react';
import {
  contract, createSeamHost, runSeamMatrix, type SeamCells, type SeamProfile,
} from './helpers/seam-harness';
import {
  devMenuSections, devMenuSectionsVersion, isDevMenuSectionCurrent, loadDevMenuSectionBody,
  registerDevMenuSection, subscribeDevMenuSections, unregisterDevMenuSections,
} from '../src/core/hmi/dev-menu-sections';

const Body: ComponentType = () => null;
const load = () => Promise.resolve(Body);
let sequence = 0;
const offs: Array<() => void> = [];

interface Ctx {
  /** Prefix that keeps this case's ids apart from other cases (the registry is module-level). */
  prefix: string;
  calls: string[];
  version: number;
  versionAtCall: number;
  notified: number;
  notifiedAtCall: number;
}

const idOf = (ctx: Ctx, key: string) => `${ctx.prefix}${key}`;
const held = (ctx: Ctx) => devMenuSections().filter((e) => e.id.startsWith(ctx.prefix)).map((e) => e.id.slice(ctx.prefix.length));

const PROFILE: SeamProfile<Ctx> = {
  seam: 'dev-menu-sections',
  setup() {
    const ctx: Ctx = { prefix: `seam-dev-${++sequence}-`, calls: [], version: devMenuSectionsVersion(), versionAtCall: -1, notified: 0, notifiedAtCall: 0 };
    offs.push(subscribeDevMenuSections(() => { ctx.notified++; ctx.version = devMenuSectionsVersion(); }));
    return ctx;
  },
  register(ctx, plugin, key, order) {
    const register = () => {
      registerDevMenuSection({ id: idOf(ctx, key), title: `Section ${key}`, order, load }, { id: plugin.self.id, events: plugin.context.events });
    };
    register();
    // No onDeactivate/dispose cleanup: the registry must release by owner. Activation re-registers.
    plugin.self.onActivate = register;
  },
  callPoint(ctx) {
    ctx.calls = held(ctx);
    ctx.versionAtCall = devMenuSectionsVersion();
    ctx.notifiedAtCall = ctx.notified;
  },
  held,
  called: (ctx) => ctx.calls,
  expectedOrder: (regs) => regs.map((r, index) => ({ ...r, index }))
    .sort((a, b) => a.order - b.order || a.index - b.index).map((r) => r.key),
  late(ctx, key) {
    contract(devMenuSectionsVersion() > ctx.versionAtCall, 'late section did not advance the registry revision');
    contract(ctx.notified > ctx.notifiedAtCall, 'late section did not notify subscribers');
    contract(held(ctx).includes(key), `late section '${key}' is not listed`);
  },
  async deferredImport(host, ctx) {
    let resolveBody!: (c: ComponentType) => void;
    const pending = new Promise<ComponentType>((r) => { resolveBody = r; });
    host.install('seam-fake-deferred', (_viewer, context, self) => {
      registerDevMenuSection({ id: idOf(ctx, 'deferred'), title: 'Deferred', load: () => pending }, { id: self.id, events: context.events });
    });
    const entry = devMenuSections().find((e) => e.id === idOf(ctx, 'deferred'));
    contract(!!entry, 'deferred section was not registered');
    const body = loadDevMenuSectionBody(entry!);
    host.remove('seam-fake-deferred');
    resolveBody(Body);
    contract((await body) === null, 'a load() settling after the owner was removed still yields a body');
    contract(!isDevMenuSectionCurrent(entry!), 'the released entry is still current');
    contract(!held(ctx).includes('deferred'), 'the released section is still listed');
  },
};

const CELLS: SeamCells = {
  'two-fakes': 'check',
  'late-registration': 'check',
  'release-on-disable': 'check',
  'release-on-model-clear': { na: 'a dev-menu section is installation-scoped presentation, like a declared slot (contract-ui-surfaces 6: deactivation and dispose), not a resource built for a model' },
  'release-on-dispose': 'check',
  order: 'check',
  'deferred-import': 'check',
};

afterEach(() => {
  offs.splice(0).reverse().forEach((off) => off());
  for (const e of devMenuSections()) if (e.id.startsWith('seam-dev-')) unregisterDevMenuSections(e.owner);
});

describe('seam dev-menu-sections (plan-2700 P1, contract-plugins 11)', () => {
  let results: Awaited<ReturnType<typeof runSeamMatrix>>;
  it('runs the matrix on the real plugin host', async () => {
    results = await runSeamMatrix(PROFILE, CELLS);
  }, 60_000);
  for (const c of Object.keys(CELLS) as (keyof SeamCells)[]) {
    it(`${c}: ${JSON.stringify(CELLS[c])}`, () => {
      const result = results[c];
      expect(result.status, result.detail).toBe(CELLS[c] === 'check' ? 'ok' : 'na');
    });
  }

  it('model clear keeps the sections of both owners (installation-scoped, ui-surfaces 6)', async () => {
    const host = createSeamHost();
    try {
      const ctx = PROFILE.setup(host);
      host.install('seam-dev-owner-a', (_v, context, self) => { registerDevMenuSection({ id: idOf(ctx, 'a'), title: 'A', load }, { id: self.id, events: context.events }); });
      host.install('seam-dev-owner-b', (_v, context, self) => { registerDevMenuSection({ id: idOf(ctx, 'b'), title: 'B', load }, { id: self.id, events: context.events }); });
      await host.load();
      host.clearModel();
      expect(held(ctx)).toEqual(['a', 'b']);
    } finally {
      host.remove('seam-dev-owner-a'); host.remove('seam-dev-owner-b'); host.dispose();
    }
  });

  it('a disposer releases only its own entry and is idempotent; a stale disposer after re-registration does nothing', () => {
    const ctx = PROFILE.setup(undefined as never);
    const offA = registerDevMenuSection({ id: idOf(ctx, 'a'), title: 'A', load }, 'seam-dev-owner');
    registerDevMenuSection({ id: idOf(ctx, 'b'), title: 'B', load }, 'seam-dev-owner');
    offA();
    const v = devMenuSectionsVersion();
    offA();
    expect(devMenuSectionsVersion()).toBe(v);
    expect(held(ctx)).toEqual(['b']);
    const offB1 = devMenuSections().find((e) => e.id === idOf(ctx, 'b'))!;
    const offB2 = registerDevMenuSection({ id: idOf(ctx, 'b'), title: 'B2', load }, 'seam-dev-owner');
    expect(isDevMenuSectionCurrent(offB1)).toBe(false);
    offB2();
    expect(held(ctx)).toEqual([]);
  });

  it('a pending user-disable notification (plugin not installed) releases nothing', () => {
    const ctx = PROFILE.setup(undefined as never);
    const listeners: Array<(e: { kind: string; id: string; pending?: true }) => void> = [];
    const events = { on: (_e: 'plugins-changed', l: (e: { kind: string; id: string; pending?: true }) => void) => { listeners.push(l); return () => {}; } };
    registerDevMenuSection({ id: idOf(ctx, 'a'), title: 'A', load }, { id: 'seam-dev-pending', events });
    listeners.forEach((l) => l({ kind: 'user-disabled', id: 'seam-dev-pending', pending: true }));
    expect(held(ctx)).toEqual(['a']);
    listeners.forEach((l) => l({ kind: 'user-disabled', id: 'seam-dev-other' }));
    expect(held(ctx)).toEqual(['a']);
    listeners.forEach((l) => l({ kind: 'removed', id: 'seam-dev-pending' }));
    expect(held(ctx)).toEqual([]);
  });
});

describe('owner release follows the event source and the viewer shutdown (post-impl review W1, W2)', () => {
  type Listener = (e: { kind: string; id: string; pending?: true }) => void;
  function fakeSource() {
    const listeners = new Set<Listener>();
    let offs = 0;
    const src = {
      isDisposed: false,
      on: (_e: 'plugins-changed', l: Listener) => { listeners.add(l); return () => { listeners.delete(l); offs++; }; },
      emit: (e: { kind: string; id: string }) => { for (const l of [...listeners]) l(e); },
      get listeners() { return listeners.size; },
      get offs() { return offs; },
    };
    return src;
  }

  it('W1: a disposed source releases its entries without a removed event; a late load renders nothing', async () => {
    const ctx = PROFILE.setup(undefined as never);
    const src = fakeSource();
    let resolveBody!: (c: ComponentType) => void;
    const pending = new Promise<ComponentType>((r) => { resolveBody = r; });
    registerDevMenuSection({ id: idOf(ctx, 'a'), title: 'A', load: () => pending }, { id: 'seam-dev-w1', events: src });
    const entry = devMenuSections().find((e) => e.id === idOf(ctx, 'a'))!;
    const body = loadDevMenuSectionBody(entry);
    src.isDisposed = true; // RVViewer.dispose(): plugins disposed, no plugins-changed
    expect(held(ctx)).toEqual([]);
    resolveBody(Body);
    expect(await body).toBeNull();
    expect(src.listeners).toBe(0);
  });

  it('W1: the real viewer shutdown (isDisposed) releases a fake that never cleans up', async () => {
    const host = createSeamHost();
    try {
      const ctx = PROFILE.setup(host);
      host.install('seam-dev-shutdown', (_v, context, self) => {
        registerDevMenuSection({ id: idOf(ctx, 'a'), title: 'A', load }, { id: self.id, events: context.events });
      });
      expect(held(ctx)).toEqual(['a']);
      (host.internals as { _disposed?: boolean })._disposed = true; // what RVViewer.dispose() sets first
      expect(held(ctx)).toEqual([]);
    } finally {
      host.dispose();
    }
  });

  it('W2: a release from one source keeps the entries of the same owner id from another source', () => {
    const ctx = PROFILE.setup(undefined as never);
    const s1 = fakeSource(), s2 = fakeSource();
    registerDevMenuSection({ id: idOf(ctx, 'a'), title: 'A', load }, { id: 'seam-dev-w2', events: s1 });
    registerDevMenuSection({ id: idOf(ctx, 'b'), title: 'B', load }, { id: 'seam-dev-w2', events: s2 });
    s1.emit({ kind: 'removed', id: 'seam-dev-w2' });
    expect(held(ctx)).toEqual(['b']);
    expect(s1.listeners).toBe(0);
    expect(s2.listeners).toBe(1);
    s2.emit({ kind: 'user-disabled', id: 'seam-dev-w2' });
    expect(held(ctx)).toEqual([]);
    expect(s2.listeners).toBe(0);
  });

  it('W2: replacing a registration releases the orphaned subscription of the old source', () => {
    const ctx = PROFILE.setup(undefined as never);
    const s1 = fakeSource(), s2 = fakeSource();
    registerDevMenuSection({ id: idOf(ctx, 'c'), title: 'C', load }, { id: 'seam-dev-old', events: s1 });
    expect(s1.listeners).toBe(1);
    const off = registerDevMenuSection({ id: idOf(ctx, 'c'), title: 'C2', load }, { id: 'seam-dev-new', events: s2 });
    expect(s1.listeners).toBe(0);
    // The old owner's notification no longer touches the replacement.
    s1.emit({ kind: 'removed', id: 'seam-dev-old' });
    expect(held(ctx)).toEqual(['c']);
    off();
    expect(s2.listeners).toBe(0);
  });
});
