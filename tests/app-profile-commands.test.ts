// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 D6 — the command side of the app profile layer: a positive allowlist over the whole
 * registry, checked in `enabled`, `prepare`, `preload` and `execute` before anything loads, and
 * once more before `run` after an asynchronous load. Kind `unavailable`, one text for every origin,
 * no macro line, and a standard registry behaves exactly as before without a profile.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry, type CommandImpl, type ExecutedEvent } from '../src/core/hmi/rv-command-registry';
import { applyAppProfile, commandRefusal, _resetAppProfileForTest, type AppProfile } from '../src/core/rv-app-profile';

const identity = { projectId: 'p', documentId: 'd' };
const REASON = 'Not part of Robot Planner. Available in realvirtual.';
const viewer = { modes: { activeMode: 'editor' } } as unknown as RVViewer;

function profile(extra: Partial<NonNullable<AppProfile['commands']>> = {}): AppProfile {
  return { commands: { allow: ['probe.allowed', 'ik.*', 'ui.panel.open'], reason: REASON, ...extra } };
}

function fixture(ids: string[] = ['probe.allowed', 'probe.blocked']) {
  const registry = new CommandRegistry();
  const run = vi.fn(async () => 'ran');
  const load = vi.fn(async (): Promise<CommandImpl<Record<string, unknown>>> => ({ enabled: () => true, run }));
  for (const id of ids) {
    registry.register({
      id, label: id, scope: 'none', readOnly: false, macro: true, available: true,
      unavailableReason: 'nope', argsSchema: {}, impl: load,
    });
  }
  return { registry, run, load };
}

afterEach(() => _resetAppProfileForTest());

describe('refusal on every path', () => {
  it('enabled, prepare, preload and execute refuse an unlisted command without loading it', async () => {
    const { registry, run, load } = fixture();
    applyAppProfile('app', profile(), identity);
    expect(registry.enabled('probe.blocked', {}, viewer)).toEqual({ reason: REASON, kind: 'unavailable' });
    expect(await registry.prepare('probe.blocked', { handle: null, selection: [] }, {}, viewer))
      .toEqual({ ok: false, kind: 'unavailable', reason: REASON });
    await registry.preload(['probe.blocked'], viewer);
    expect(await registry.execute('probe.blocked', {}, { viewer, origin: 'ui' }))
      .toEqual({ ok: false, kind: 'unavailable', reason: REASON });
    expect(load).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('answers the same text and kind for every origin', async () => {
    const { registry } = fixture();
    applyAppProfile('app', profile(), identity);
    const answers = await Promise.all((['ui', 'shortcut', 'mcp', 'signal'] as const)
      .map((origin) => registry.execute('probe.blocked', {}, { viewer, origin })));
    for (const answer of answers) expect(answer).toEqual({ ok: false, kind: 'unavailable', reason: REASON });
  });

  it('lets a listed command and a family pattern run', async () => {
    const { registry, run } = fixture(['probe.allowed', 'ik.path.run']);
    applyAppProfile('app', profile(), identity);
    expect(await registry.execute('probe.allowed', {}, { viewer, origin: 'ui' })).toEqual({ ok: true, value: 'ran' });
    expect(await registry.execute('ik.path.run', {}, { viewer, origin: 'mcp' })).toEqual({ ok: true, value: 'ran' });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('refuses the workspace mode switch like any other unlisted command', async () => {
    const { registry, run } = fixture(['workspace.setMode']);
    applyAppProfile('app', profile(), identity);
    expect(await registry.execute('workspace.setMode', { mode: 'hmi' }, { viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, kind: 'unavailable', reason: REASON });
    expect(run).not.toHaveBeenCalled();
  });

  it('writes no macro line and publishes no executed event for a refused command', async () => {
    const { registry } = fixture();
    const events: ExecutedEvent[] = [];
    registry.onExecuted((e) => events.push(e));
    applyAppProfile('app', profile(), identity);
    await registry.execute('probe.blocked', {}, { viewer, origin: 'mcp' });
    expect(events).toEqual([]);
  });
});

describe('re-check after the asynchronous load', () => {
  it('refuses when the profile arrives while the implementation is loading, and never runs', async () => {
    const registry = new CommandRegistry();
    const run = vi.fn(async () => 'ran');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    registry.register({
      id: 'probe.slow', label: 'slow', scope: 'none', readOnly: false, macro: true, available: true,
      unavailableReason: 'nope', argsSchema: {},
      impl: async () => { await gate; return { enabled: () => true, run }; },
    });
    const pending = registry.execute('probe.slow', {}, { viewer, origin: 'ui' });
    applyAppProfile('app', { commands: { allow: [], reason: REASON } }, identity);
    release();
    expect(await pending).toMatchObject({ ok: false, kind: 'unavailable', reason: REASON });
    expect(run).not.toHaveBeenCalled();
  });
});

describe('argument rules', () => {
  const rules = profile({ args: { 'ui.panel.open': { panelId: ['robot-planner-actions', 'import'] } } });

  it('allows a listed panel and refuses any other, for open and toggle', () => {
    applyAppProfile('app', { commands: { ...rules.commands!, allow: ['ui.panel.open', 'ui.panel.toggle'],
      args: { 'ui.panel.open': { panelId: ['import'] }, 'ui.panel.toggle': { panelId: ['import'] } } } }, identity);
    for (const id of ['ui.panel.open', 'ui.panel.toggle']) {
      expect(commandRefusal(id, { panelId: 'import' })).toBeNull();
      expect(commandRefusal(id, { panelId: 'kinematics' })).toBe(REASON);
      expect(commandRefusal(id, {})).toBe(REASON);
    }
  });

  it('asks the argument-free question without a target (preload, enabled without arguments)', () => {
    applyAppProfile('app', rules, identity);
    expect(commandRefusal('ui.panel.open', undefined, undefined, true)).toBeNull();
    expect(commandRefusal('ui.panel.open', undefined)).toBe(REASON);
  });

  it('refuses ui.panel.open for a panel outside the list on execute', async () => {
    const registry = new CommandRegistry();
    const run = vi.fn(async () => 'opened');
    registry.register({
      id: 'ui.panel.open', label: 'open', scope: 'none', readOnly: false, macro: false, available: true,
      unavailableReason: 'nope', argsSchema: { panelId: 'string' },
      impl: async () => ({ enabled: () => true, run }),
    });
    applyAppProfile('app', rules, identity);
    expect(await registry.execute('ui.panel.open', { panelId: 'kinematics' }, { viewer, origin: 'mcp' }))
      .toMatchObject({ ok: false, kind: 'unavailable', reason: REASON });
    expect(await registry.execute('ui.panel.open', { panelId: 'import' }, { viewer, origin: 'ui' }))
      .toMatchObject({ ok: true });
  });

  function socketViewer(withSelector: boolean): RVViewer {
    const node = new Object3D();
    node.userData.realvirtual = { AssetSocket: {}, ...(withSelector ? { LibrarySelector: {} } : {}) };
    return { registry: { getNodeByAddress: () => node } } as unknown as RVViewer;
  }

  it('limits layout.socketReplace to sockets that carry the component', () => {
    applyAppProfile('app', { commands: { allow: ['layout.socketReplace'], reason: REASON,
      args: { 'layout.socketReplace': { socketHas: 'LibrarySelector' } } } }, identity);
    const args = { socketAddress: 'occ#node' };
    expect(commandRefusal('layout.socketReplace', args, socketViewer(true))).toBeNull();
    expect(commandRefusal('layout.socketReplace', args, socketViewer(false))).toBe(REASON);
    expect(commandRefusal('layout.socketReplace', { socketAddress: 'no-address' }, socketViewer(true))).toBe(REASON);
    expect(commandRefusal('layout.socketReplace', args, undefined)).toBe(REASON);
  });
});

describe('union of owners and the standard product', () => {
  it('needs every owner to allow, and releases one owner without touching the other', () => {
    const a = applyAppProfile('a', { commands: { allow: ['x', 'both'], reason: 'a' } }, identity);
    applyAppProfile('b', { commands: { allow: ['y', 'both'], reason: 'b' } }, identity);
    expect(commandRefusal('x', {})).toBe('b');
    expect(commandRefusal('both', {})).toBeNull();
    a();
    expect(commandRefusal('x', {})).toBe('b');
    expect(commandRefusal('y', {})).toBeNull();
  });

  it('does not change a registry without a profile', async () => {
    const { registry, run } = fixture();
    await registry.preload(['probe.blocked'], viewer);
    expect(registry.enabled('probe.blocked', {}, viewer)).toBe(true);
    expect(await registry.execute('probe.blocked', {}, { viewer, origin: 'ui' })).toEqual({ ok: true, value: 'ran' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(commandRefusal('anything', undefined)).toBeNull();
  });
});
