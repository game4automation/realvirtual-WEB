// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { CommandError, type CommandContext, type CommandImpl } from '../hmi/rv-command-registry';
import type { SignalOverlay } from '../engine/rv-signal-overlay';
import { testFaultTable, type TestFaultEntry as Entry } from './test-fault-state';
import { testScopeOf } from './rv-test-scope';

export interface TestFaultArgs {
  target: string;
  type: 'StuckTrue' | 'StuckFalse' | 'Frozen' | 'Inverted' | 'Delayed' | 'Bouncing';
  stuckValue?: number;
  delayOnMs?: number;
  delayOffMs?: number;
  bounceDurationMs?: number;
  bounceIntervalMs?: number;
  scope?: string;
}
export interface TestFaultExtension {
  createOverlay(args: TestFaultArgs, raw: boolean | number, name: string): SignalOverlay | string;
}
const extensions = new WeakMap<object, { extension: TestFaultExtension; references: number }>();
export function registerTestFaultExtension(viewer: object, extension: TestFaultExtension): () => void {
  let registration = extensions.get(viewer);
  if (registration?.extension !== extension) {
    registration = { extension, references: 0 };
    extensions.set(viewer, registration);
  }
  registration.references++;
  const current = registration;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (--current.references === 0 && extensions.get(viewer) === current) extensions.delete(viewer);
  };
}
function faultsOf(ctx: CommandContext) {
  return ctx.viewer._pluginContext.forPlugin('test:fault').signals?.scenarioFaults;
}
function tableOf(ctx: CommandContext) { return testFaultTable(ctx.viewer.signalStore!); }
function resolve(ctx: CommandContext, target: string): { name: string } | { reason: string } {
  const store = ctx.viewer.signalStore!;
  if (store.get(target) !== undefined) return { name: target };
  // Resolve typed input through file identity, but refuse guessed targets.
  const registry = ctx.viewer.registry;
  const resolved = registry?.findNodeForUser(target);
  if (!resolved) return { reason: 'target not resolvable' };
  if (resolved.via === 'guess') return { reason: 'target is only a guess' };
  const node = resolved.node;
  const sensor = node ? registry!.componentOn<{ SensorOccupied?: string | null }>(node, 'Sensor') : null;
  if (!sensor) return { reason: 'target not resolvable' };
  if (!sensor.SensorOccupied) return { reason: 'sensor has no output signal' };
  const name = store.exactNameForPath(sensor.SensorOccupied);
  return name === undefined ? { reason: 'target not resolvable' } : { name };
}
function guard(ctx: CommandContext, args: { scope?: string; target?: string } | undefined): string | null {
  if (!ctx.viewer?.signalStore) return 'No signal store.';
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'Wrong argument type.';
  if (args.scope !== undefined) {
    const scope = testScopeOf(ctx.viewer);
    if (scope.isClosing) return 'The test scope is closing.';
    if (typeof args.scope !== 'string' || !scope.owns(args.scope)) return 'scope token does not belong to the open test scope';
  }
  if (args.target !== undefined && typeof args.target !== 'string') return 'Wrong target type.';
  if (!faultsOf(ctx)) return 'unavailable: test fault facade';
  return null;
}
const types = ['StuckTrue', 'StuckFalse', 'Frozen', 'Inverted', 'Delayed', 'Bouncing'];
function extended(args: TestFaultArgs) { return args.type !== 'StuckTrue' && args.type !== 'StuckFalse'; }
export const testFaultSet: CommandImpl<TestFaultArgs, unknown> = {
  enabled(ctx, args) {
    const reason = guard(ctx, args);
    if (reason) return { reason };
    if (typeof args.target !== 'string' || !args.target) return { reason: 'target not resolvable' };
    if (!types.includes(args.type)) return { reason: 'Unknown fault type.' };
    for (const key of ['stuckValue', 'delayOnMs', 'delayOffMs', 'bounceDurationMs', 'bounceIntervalMs'] as const) {
      const value = args[key];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) return { reason: `Wrong finite number type: ${key}` };
      if (value !== undefined && key !== 'stuckValue' && value < 0) return { reason: `Negative time: ${key}` };
    }
    const target = resolve(ctx, args.target);
    if ('reason' in target) return target;
    const store = ctx.viewer.signalStore!;
    if (typeof store.get(target.name) === 'string' || /Text|String/.test(store.getType(target.name) ?? '')) return { reason: 'Text signals do not support test faults.' };
    if (store.isForced(target.name)) return { reason: 'signal is forced' };
    if (store.isScenarioFaulted(target.name)) return { reason: 'signal already carries an active scenario fault' };
    if (extended(args) && !ctx.viewer.features?.isDeclared('training')) return { reason: 'unavailable: training test faults' };
    return true;
  },
  async run(ctx, args) {
    let refusal = testFaultSet.enabled(ctx, args);
    if (refusal !== true) throw new CommandError(refusal.reason);
    let extension: TestFaultExtension | undefined;
    if (extended(args)) {
      await ctx.viewer.features!.ensure('training', 'command:test.fault.set');
      if (ctx.isCurrent?.() === false) throw new Error('aborted');
      extension = extensions.get(ctx.viewer)?.extension;
      if (!extension) throw new CommandError('unavailable: training test fault extension');
      refusal = testFaultSet.enabled(ctx, args);
      if (refusal !== true) throw new CommandError(refusal.reason);
    }
    if (ctx.isCurrent?.() === false) throw new Error('aborted');
    const target = resolve(ctx, args.target);
    if ('reason' in target) throw new CommandError(target.reason);
    const { name } = target;
    const store = ctx.viewer.signalStore!;
    const raw = store.getRaw(name) as boolean | number;
    const value = typeof raw === 'boolean' ? args.type === 'StuckTrue' : args.stuckValue ?? (args.type === 'StuckTrue' ? 1 : 0);
    const original: SignalOverlay | string = extension ? extension.createOverlay(args, raw, name) : { transform: () => value, nextTransition: () => Infinity };
    if (typeof original === 'string') throw new CommandError(original);
    // Own the writer identity without modifying an extension's overlay object.
    const overlay: SignalOverlay = {
      writer: { writerId: 'test:fault', writerKind: 'plugin' },
      transform: (raw, simTime) => original.transform(raw, simTime),
      nextTransition: simTime => original.nextTransition(simTime),
      ...(original.rebaseTime ? { rebaseTime: (fromTime: number, toTime: number) => original.rebaseTime!(fromTime, toTime) } : {}),
      get state() { return original.state; },
      get configurationKey() { return original.configurationKey; },
    };
    // Extension code is external: recheck immediately before booking and mutation.
    refusal = testFaultSet.enabled(ctx, args);
    if (refusal !== true) throw new CommandError(refusal.reason);
    if (ctx.isCurrent?.() === false) throw new Error('aborted');
    const faults = faultsOf(ctx)!;
    const table = tableOf(ctx);
    const before = store.forceRevision(name);
    const entry: Entry = {
      overlay, revision: before + 1, scopeToken: args.scope, owned: false, settled: false,
      stillMine: () => entry.settled || (entry.owned && store.forceRevision(name) === entry.revision && faults.getAll().get(name) === overlay),
      revert: () => {
        if (entry.settled) return;
        if (!entry.stillMine()) throw new Error('changed by another writer');
        const revision = store.forceRevision(name);
        faults.clear(name);
        if (store.forceRevision(name) !== revision + 1) throw new Error('changed by another writer during release');
        entry.settled = true;
        if (table.get(name) === entry) table.delete(name);
      },
    };
    let booked = false;
    if (args.scope !== undefined) {
      booked = testScopeOf(ctx.viewer).book(args.scope, { description: `test.fault.set ${name}`, stillMine: entry.stillMine, revert: entry.revert, revertSync: entry.revert });
      if (!booked) throw new CommandError('The test scope is closing.');
    }
    try {
      faults.set(name, overlay);
    } finally {
      entry.owned = store.forceRevision(name) === before + 1 && faults.getAll().get(name) === overlay;
      if (store.forceRevision(name) === before) entry.settled = true;
      if (faults.getAll().get(name) === overlay) table.set(name, entry);
    }
    return { name, type: args.type, booked };
  },
};
export const testFaultClear: CommandImpl<{ target?: string; scope?: string }, unknown> = {
  enabled(ctx, args) {
    const reason = guard(ctx, args);
    if (reason) return { reason };
    if (args.target !== undefined) {
      const target = resolve(ctx, args.target);
      if ('reason' in target) return target;
      if (!tableOf(ctx).has(target.name)) return { reason: 'fault is not a test fault' };
    }
    return true;
  },
  run(ctx, args) {
    const refusal = testFaultClear.enabled(ctx, args);
    if (refusal !== true) throw new CommandError(refusal.reason);
    const table = tableOf(ctx);
    const target = args.target === undefined ? undefined : resolve(ctx, args.target);
    if (target && 'reason' in target) throw new CommandError(target.reason);
    const cleared: string[] = [];
    const skipped: { name: string; reason: string }[] = [];
    for (const [name, entry] of [...table]) {
      if (target && target.name !== name) continue;
      if (args.scope !== undefined && entry.scopeToken !== args.scope) {
        skipped.push({ name, reason: 'fault belongs to another scope' }); continue;
      }
      if (!entry.stillMine()) { skipped.push({ name, reason: 'changed by another writer' }); continue; }
      try { entry.revert(); cleared.push(name); }
      catch { skipped.push({ name, reason: 'changed by another writer during release' }); }
    }
    return { cleared, skipped, booked: args.scope !== undefined };
  },
};
