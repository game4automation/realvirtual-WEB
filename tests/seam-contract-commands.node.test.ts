// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2673 F5, plan-2706 — contract test of the seam `commands` (profile in
 * tests/fixtures/seam-surface.json).
 *
 * `commandRegistry.register(desc)` returns a generation-guarded disposer and is visible at once.
 * A plugin registers through `context.commands.register(desc)`, which records the plugin as owner
 * (plan-2706 D2): user deactivation parks the owner's commands (their place in list() stays,
 * D8), removePlugin and the plugin dispose at viewer end release them for good (D10). The fakes
 * follow the documented plugin pattern (D11): register in init and again in onActivate, and never
 * release anything themselves. Order rule (D1): the first registration of an id sets its place.
 * Model clear is n/a (D5): commands are installation-wide.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SEAM_FAKE_OWNERS, contract, runSeamMatrix, type SeamCells, type SeamProfile } from './helpers/seam-harness';
import { CommandRegistry, commandRegistry, type CommandDescriptor } from '../src/core/hmi/rv-command-registry';

const KEYS = ['a', 'b'];

function descriptor(id: string, label = id): CommandDescriptor {
  return {
    id, label, readOnly: true, scope: 'none', available: true, unavailableReason: '', argsSchema: {},
    impl: () => Promise.resolve(null),
  } as unknown as CommandDescriptor;
}

interface Ctx { registry: CommandRegistry }

/** The facade writes into the app-wide registry; each case starts without the fakes' entries. */
function releaseFakes(): void {
  for (const owner of Object.values(SEAM_FAKE_OWNERS)) commandRegistry.releaseOwner(owner);
}

const PROFILE: SeamProfile<Ctx> = {
  seam: 'commands',
  setup: () => { releaseFakes(); return { registry: commandRegistry }; },
  register(_ctx, { context, self }, key) {
    // D11: register in init and again in onActivate (re-enable calls onActivate, not init).
    const registerCommands = (): void => { context.commands.register(descriptor(key)); };
    registerCommands();
    self.onActivate = registerCommands;
  },
  callPoint() { /* list() is read directly; dispatch looks the id up */ },
  held: (ctx) => ctx.registry.list().map((d) => d.id).filter((id) => KEYS.includes(id)),
  expectedOrder: (regs) => regs.map((r) => r.key),
  late(ctx, key) {
    contract(ctx.registry.get(key) !== undefined, `late command '${key}' is not visible at once`);
    contract(ctx.registry.list().some((d) => d.id === key), `late command '${key}' is not listed`);
  },
};

const CELLS: SeamCells = {
  'two-fakes': 'check',
  'late-registration': 'check',
  'release-on-disable': 'check',
  'release-on-model-clear': { na: 'plan-2706 D5: commands are installation-wide and survive a model change; a plugin that builds a command for one model releases it itself on model clear (plugins 4)' },
  'release-on-dispose': 'check',
  order: 'check',
  'deferred-import': { na: 'a descriptor registers synchronously; its lazy impl() resolves per dispatch and registers nothing' },
};

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { releaseFakes(); vi.restoreAllMocks(); });

describe('seam commands (plan-2673, plugins 4, commands-mcp)', () => {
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

  it('the disposer is generation-guarded: a stale disposer leaves the newer registration in place', () => {
    const registry = new CommandRegistry();
    const first = registry.register(descriptor('x', 'first'));
    const second = registry.register(descriptor('x', 'second'));
    first();
    expect(registry.get('x')?.label).toBe('second');
    second();
    expect(registry.get('x')).toBeUndefined();
  });

  it('order rule D1: a re-registration keeps the first place of its id (last wins, place stays)', () => {
    const registry = new CommandRegistry();
    registry.register(descriptor('a'));
    registry.register(descriptor('b'));
    registry.register(descriptor('a', 'a2'));
    expect(registry.list().map((d) => d.id)).toEqual(['a', 'b']);
    expect(registry.get('a')?.label).toBe('a2');
  });

  it('[b,a] regression (D8): an ownerless dispose and re-registration moves the id to the end', () => {
    const registry = new CommandRegistry();
    const disposeA = registry.register(descriptor('a'));
    registry.register(descriptor('b'));
    disposeA();
    registry.register(descriptor('a'));
    expect(registry.list().map((d) => d.id)).toEqual(['b', 'a']);
  });
});
