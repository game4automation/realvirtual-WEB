// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2673 §9.2 — self-test of tests/helpers/seam-harness.ts: the harness does not check empty.
 *
 * A registry defined here keeps the profile (order, then registration; suspend on deactivation and
 * restore in place on reactivation; drop on model clear and removal). With it every cell is green.
 * Each deliberately broken variant fails exactly its cell: wrong order -> 'order'; a missing release
 * -> the matching 'release-on-*'; a fake whose init throws (logged by the host) -> every case that
 * installs it. Gap bookkeeping: a gap whose check passes reports "gap closed"; a gap that is not in
 * knownGaps[] fails.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contract, runSeamMatrix, SEAM_CASES, type Registration, type SeamCells, type SeamHost, type SeamProfile } from './helpers/seam-harness';

type Fault = 'none' | 'order' | 'release-on-disable' | 'release-on-model-clear' | 'release-on-dispose' | 'init-error'
  | 'wipe-on-disable' | 'wipe-on-dispose' | 'missing-a' | 'missing-b';

class SelfTestRegistry {
  private entries: { owner: string; key: string; order: number; seq: number; hidden: boolean }[] = [];
  private seqByOwner = new Map<string, number>();
  constructor(private readonly fault: Fault) {}
  register(owner: string, key: string, order: number): void {
    if (this.fault === 'init-error') throw new Error('self-test init failure');
    if (this.fault === `missing-${key}`) return;
    if (!this.seqByOwner.has(owner)) this.seqByOwner.set(owner, this.seqByOwner.size);
    this.entries.push({ owner, key, order, seq: this.seqByOwner.get(owner)!, hidden: false });
  }
  list(): string[] {
    const visible = this.entries.filter((e) => !e.hidden);
    const sorted = this.fault === 'order' ? visible : [...visible].sort((a, b) => a.order - b.order || a.seq - b.seq);
    return sorted.map((e) => e.key);
  }
  onPluginsChanged(kind: string, id: string): void {
    if ((kind === 'user-disabled' && this.fault === 'wipe-on-disable') || (kind === 'removed' && this.fault === 'wipe-on-dispose')) this.entries = [];
    if (kind === 'user-disabled' && this.fault !== 'release-on-disable') for (const e of this.entries) if (e.owner === id) e.hidden = true;
    if (kind === 'user-enabled') for (const e of this.entries) if (e.owner === id) e.hidden = false;
    if (kind === 'removed' && this.fault !== 'release-on-dispose') this.entries = this.entries.filter((e) => e.owner !== id);
  }
  onModelCleared(): void {
    if (this.fault !== 'release-on-model-clear') this.entries = [];
  }
}

interface Ctx { registry: SelfTestRegistry; atCall: string[] }

function profile(fault: Fault): SeamProfile<Ctx> {
  return {
    seam: 'selftest',
    setup(host: SeamHost): Ctx {
      const registry = new SelfTestRegistry(fault);
      host.viewer.on('plugins-changed', (e) => registry.onPluginsChanged(e.kind, e.id));
      host.viewer.on('model-cleared', () => registry.onModelCleared());
      return { registry, atCall: [] };
    },
    register(ctx, plugin, key, order) { ctx.registry.register(plugin.self.id, key, order); },
    callPoint(ctx) { ctx.atCall = ctx.registry.list(); },
    held: (ctx) => ctx.registry.list(),
    called: (ctx) => ctx.atCall,
    expectedOrder: (regs: readonly Registration[]) => regs.map((r, i) => ({ ...r, i })).sort((a, b) => a.order - b.order || a.i - b.i).map((r) => r.key),
    late(ctx, key) { contract(ctx.registry.list().includes(key), `late '${key}' missing`); },
  };
}

const FIXTURE = { seams: [{ id: 'selftest', orderRule: 'order, then registration' }], knownGaps: [{ seam: 'selftest', case: 'listed-gap' }] };
const ALL_CHECK: SeamCells = {
  'two-fakes': 'check', 'late-registration': 'check', 'release-on-disable': 'check', 'release-on-model-clear': 'check',
  'release-on-dispose': 'check', order: 'check', 'deferred-import': { na: 'synchronous self-test registry' },
};
const statuses = (r: Awaited<ReturnType<typeof runSeamMatrix>>) => Object.fromEntries(SEAM_CASES.map((c) => [c, r[c].status]));

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('seam harness self-test (plan-2673 §9.2)', () => {
  it('a registry that keeps the profile is green in every cell', async () => {
    const r = await runSeamMatrix(profile('none'), ALL_CHECK, FIXTURE);
    expect(statuses(r), JSON.stringify(r)).toEqual({ ...Object.fromEntries(SEAM_CASES.map((c) => [c, 'ok'])), 'deferred-import': 'na' });
  });

  it.each(['order', 'release-on-disable', 'release-on-model-clear', 'release-on-dispose'] as const)('a registry broken in %s fails exactly that cell', async (fault) => {
    const r = await runSeamMatrix(profile(fault), ALL_CHECK, FIXTURE);
    const failed = SEAM_CASES.filter((c) => r[c].status === 'failed');
    expect(failed, JSON.stringify(r)).toEqual([fault]);
  });

  it('a fake whose init logs an error fails every case that installs it', async () => {
    const r = await runSeamMatrix(profile('init-error'), ALL_CHECK, FIXTURE);
    for (const c of SEAM_CASES.filter((x) => x !== 'deferred-import')) {
      expect(r[c].status, c).toBe('failed');
      expect(r[c].detail, c).toContain('logged an error');
    }
  });

  it('a listed gap whose check passes reports "gap closed"; an unlisted gap fails; a broken one stays open', async () => {
    const closed = await runSeamMatrix(profile('none'), { ...ALL_CHECK, 'release-on-disable': { gap: 'listed-gap', violation: 'release-on-disable:owner-retained' } }, FIXTURE);
    expect(closed['release-on-disable'].status).toBe('failed');
    expect(closed['release-on-disable'].detail).toContain('known gap selftest/listed-gap closed');
    const unlisted = await runSeamMatrix(profile('release-on-disable'), { ...ALL_CHECK, 'release-on-disable': { gap: 'not-listed', violation: 'release-on-disable:owner-retained' } }, FIXTURE);
    expect(unlisted['release-on-disable'].detail).toContain('is not listed in knownGaps[]');
    const open = await runSeamMatrix(profile('release-on-disable'), { ...ALL_CHECK, 'release-on-disable': { gap: 'listed-gap', violation: 'release-on-disable:owner-retained' } }, FIXTURE);
    expect(open['release-on-disable'].status).toBe('gap-open');
  });

  it('an order cell without a stated rule fails as a check and stays open as a gap', async () => {
    const noRule = { seams: [{ id: 'selftest', orderRule: null }], knownGaps: [{ seam: 'selftest', case: 'order-unstated' }] };
    const asCheck = await runSeamMatrix(profile('none'), ALL_CHECK, noRule);
    expect(asCheck.order.status).toBe('failed');
    const asGap = await runSeamMatrix(profile('none'), { ...ALL_CHECK, order: { gap: 'order-unstated', violation: 'order:rule-unstated' } }, noRule);
    expect(asGap.order.status).toBe('gap-open');
  });

  it('init errors fail even with an active, listed gap cell', async () => {
    const r = await runSeamMatrix(profile('init-error'), {
      ...ALL_CHECK, 'release-on-disable': { gap: 'listed-gap', violation: 'release-on-disable:owner-retained' },
    }, FIXTURE);
    expect(r['release-on-disable'].status).toBe('failed');
    expect(r['release-on-disable'].detail).toContain('logged an error');
    const order = await runSeamMatrix(profile('init-error'), {
      ...ALL_CHECK, order: { gap: 'listed-gap', violation: 'order:rule-unstated' },
    }, { ...FIXTURE, seams: [{ id: 'selftest', orderRule: null }] });
    expect(order.order.status).toBe('failed');
    expect(order.order.detail).toContain('logged an error');
  });

  it.each(['missing-a', 'missing-b'] as const)('registration preconditions fail with an active gap: %s', async (fault) => {
    const r = await runSeamMatrix(profile(fault), {
      ...ALL_CHECK, 'release-on-disable': { gap: 'listed-gap', violation: 'release-on-disable:owner-retained' },
    }, FIXTURE);
    expect(r['release-on-disable'].status).toBe('failed');
    expect(r['release-on-disable'].detail).toContain(`entry '${fault.slice(-1)}' was not registered`);
  });

  it('a setup error and a differently tagged violation cannot count as the expected gap', async () => {
    const cells: SeamCells = { ...ALL_CHECK, 'release-on-disable': { gap: 'listed-gap', violation: 'release-on-disable:owner-retained' } };
    const brokenSetup: SeamProfile<Ctx> = { ...profile('none'), setup() {
      contract(false, 'setup contract failed', 'release-on-disable:owner-retained');
      throw new Error('unreachable');
    } };
    const setup = await runSeamMatrix(brokenSetup, cells, FIXTURE);
    expect(setup['release-on-disable'].status).toBe('failed');
    expect(setup['release-on-disable'].detail).toContain('seam setup failed');
    const wrong = await runSeamMatrix(profile('release-on-disable'), {
      ...ALL_CHECK, 'release-on-disable': { gap: 'listed-gap', violation: 'release-on-dispose:owner-retained' },
    }, FIXTURE);
    expect(wrong['release-on-disable'].status).toBe('failed');
  });

  it.each([
    ['wipe-on-disable', 'release-on-disable'], ['wipe-on-dispose', 'release-on-dispose'],
  ] as const)('%s fails when removing A also removes B, including with an active gap', async (fault, cell) => {
    const checked = await runSeamMatrix(profile(fault), ALL_CHECK, FIXTURE);
    expect(checked[cell].status).toBe('failed');
    expect(checked[cell].detail).toContain("entry 'b' of the other owner was lost");
    const gap = await runSeamMatrix(profile(fault), {
      ...ALL_CHECK, [cell]: { gap: 'listed-gap', violation: `${cell}:owner-retained` },
    }, FIXTURE);
    expect(gap[cell].status).toBe('failed');
    expect(gap[cell].detail).toContain("entry 'b' of the other owner was lost");
  });
});
