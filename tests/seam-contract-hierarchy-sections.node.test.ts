// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import {
  contract, createSeamHost, runSeamMatrix, SEAM_CASES, type SeamCells, type SeamHost, type SeamProfile,
} from './helpers/seam-harness';
import {
  hierarchySections, loadHierarchySectionBody, registerHierarchySection, subscribeHierarchySections,
  unregisterHierarchySections,
} from '../src/core/hmi/hierarchy-sections';

const Body = () => null;
const section = { id: 'same', title: 'Section', load: async () => Body };
const ids = ({ viewer }: SeamHost) => hierarchySections(viewer).map((entry) => entry.id);

interface Context {
  host: SeamHost;
  notifications: number;
  atCall: number;
  snapshot: ReturnType<typeof hierarchySections>;
}

const PROFILE: SeamProfile<Context> = {
  seam: 'hierarchy-sections',
  setup(host) {
    const ctx: Context = { host, notifications: 0, atCall: 0, snapshot: [] };
    subscribeHierarchySections(host.viewer, () => { ctx.notifications++; });
    return ctx;
  },
  register(_ctx, { viewer, context, self }, key, order) {
    const install = () => {
      registerHierarchySection(viewer, { ...section, id: key, order }, { id: self.id, events: context.events });
    };
    install();
    // The fakes never clean up themselves. Re-activation must restore the original place.
    self.onActivate = install;
  },
  callPoint(ctx) {
    ctx.snapshot = hierarchySections(ctx.host.viewer);
    ctx.atCall = ctx.notifications;
  },
  held: ({ host }) => ids(host),
  called: ({ snapshot }) => snapshot.map((entry) => entry.id),
  expectedOrder: (regs) => [...regs].sort((a, b) => a.order - b.order).map((r) => r.key),
  late(ctx, key) {
    contract(ctx.notifications > ctx.atCall, 'late registration did not notify the host');
    contract(hierarchySections(ctx.host.viewer) !== ctx.snapshot, 'snapshot did not advance');
    contract(ids(ctx.host).includes(key), 'late registration is missing');
  },
  async deferredImport(host) {
    let resolve!: (body: typeof Body) => void;
    const pending = new Promise<typeof Body>((done) => { resolve = done; });
    host.install('deferred', (viewer, context, self) => {
      registerHierarchySection(viewer, { ...section, load: () => pending }, { id: self.id, events: context.events });
    });
    const [entry] = hierarchySections(host.viewer);
    const result = loadHierarchySectionBody(host.viewer, entry);
    host.remove('deferred');
    contract(ids(host).length === 0, 'removed owner kept its section');
    registerHierarchySection(host.viewer, section, 'replacement');
    resolve(Body);
    contract(await result === null, 'a stale import survived release and reuse of the id');
  },
};

const CELLS: SeamCells = {
  'two-fakes': 'check',
  'late-registration': 'check',
  'release-on-disable': 'check',
  'release-on-model-clear': { na: 'Installation-scoped. Retention across model clear is tested separately.' },
  'release-on-dispose': 'check',
  order: 'check',
  'deferred-import': 'check',
};

describe('seam hierarchy-sections (plan-2741 P1, plugins 11)', () => {
  it('satisfies the lifecycle matrix on the plugin host', async () => {
    const results = await runSeamMatrix(PROFILE, CELLS);
    for (const key of SEAM_CASES) {
      expect(results[key].status, key + ' ' + (results[key].detail ?? '')).toBe(CELLS[key] === 'check' ? 'ok' : 'na');
    }
  }, 60_000);

  it('keeps registrations on model clear and expires all owners and imports at viewer shutdown', async () => {
    const host = createSeamHost();
    try {
      host.install('plugin', (viewer, context, self) => {
        registerHierarchySection(viewer, section, { id: self.id, events: context.events });
      });
      registerHierarchySection(host.viewer, { ...section, id: 'other' }, 'feature');
      await host.load();
      const before = hierarchySections(host.viewer);
      host.clearModel();
      expect(ids(host)).toEqual(['same', 'other']);
      expect(hierarchySections(host.viewer)[0]).toBe(before[0]);
      const result = loadHierarchySectionBody(host.viewer, before[1]);
      // RVViewer.dispose sets this first. The harness has no renderer to tear down.
      host.internals._disposed = true;
      expect(await result).toBeNull();
      expect(ids(host)).toEqual([]);
      registerHierarchySection(host.viewer, section, 'late');
      expect(ids(host)).toEqual([]);
    } finally { host.dispose(); }
  });

  it('isolates identical ids, owners and notifications between viewers', () => {
    const a = createSeamHost();
    const b = createSeamHost();
    try {
      for (const host of [a, b]) {
        host.install('shared', (viewer, context, self) => {
          registerHierarchySection(viewer, section, { id: self.id, events: context.events });
        });
      }
      const changed = vi.fn();
      const off = subscribeHierarchySections(b.viewer, changed);
      a.disable('shared');
      expect(ids(a)).toEqual([]);
      expect(ids(b)).toEqual(['same']);
      expect(changed).not.toHaveBeenCalled();
      off();
      b.internals._disposed = true;
      expect(ids(b)).toEqual([]);
    } finally { b.dispose(); a.dispose(); }
  });

  it('ignores pending disables and detaches the old event source on replacement', () => {
    const host = createSeamHost();
    const { viewer } = host;
    try {
      const off = vi.fn();
      const events = {
        on: (_name: 'plugins-changed', listener: (event: { kind: string; id: string; pending?: true }) => void) => {
          const unsubscribe = viewer.on('plugins-changed', listener);
          return () => { off(); unsubscribe(); };
        },
      };
      registerHierarchySection(viewer, section, { id: 'owner', events });
      viewer.emit('plugins-changed', { id: 'owner', kind: 'user-disabled', pending: true });
      expect(ids(host)).toEqual(['same']);
      expect(off).not.toHaveBeenCalled();
      registerHierarchySection(viewer, section, 'replacement');
      expect(off).toHaveBeenCalledTimes(1);
      viewer.emit('plugins-changed', { id: 'owner', kind: 'removed' });
      expect(ids(host)).toEqual(['same']);
    } finally { host.dispose(); }
  });

  it('keeps the default order and ignores stale or repeated disposers', async () => {
    const host = createSeamHost();
    const { viewer } = host;
    try {
      const stale = registerHierarchySection(viewer, section, 'old');
      registerHierarchySection(viewer, { ...section, id: 'second', order: 100 }, 'other');
      const release = registerHierarchySection(viewer, section, 'new');
      const result = loadHierarchySectionBody(viewer, hierarchySections(viewer)[0]);
      registerHierarchySection(viewer, { ...section, id: 'first', order: 99 }, 'other');
      stale();
      expect(await result).toBe(Body);
      expect(ids(host)).toEqual(['first', 'same', 'second']);
      unregisterHierarchySections(viewer, 'other');
      expect(ids(host)).toEqual(['same']);
      release();
      const empty = hierarchySections(viewer);
      release();
      expect(hierarchySections(viewer)).toBe(empty);
      expect(empty).toEqual([]);
    } finally { host.dispose(); }
  });
});
