// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { HoverMenuRegistry, hoverMenuFor, type HoverMenuContext, type HoverMenuEntry } from '../src/core/hmi/hover-menu-registry';

const icon = () => null;
function context(): HoverMenuContext {
  return { viewer: {} as RVViewer, node: new Object3D(), mesh: new Object3D(),
    nodeType: 'Drive', nodePath: 'Axis', pointer: { x: 10, y: 20 }, hitPoint: null };
}
function entry(id: string, appliesTo: HoverMenuEntry['appliesTo'] = () => true): HoverMenuEntry {
  return { id, label: id, icon, appliesTo,
    command: { id: 'ui.panel.open', args: ctx => ({ target: ctx.viewer.registry?.getAddressForNode(ctx.node) }) } };
}

describe('external hover menu registrations', () => {
  it('suspends all providers during a continuous gizmo gesture and releases owners independently', () => {
    const registry = new HoverMenuRegistry(), a = {}, b = {};
    registry.register('robot', [entry('teach')]); registry.register('other', [entry('edit')]);
    registry.suppress(a, true); registry.suppress(b, true); expect(registry.applicable(context())).toEqual([]);
    registry.suppress(a, false); expect(registry.applicable(context())).toEqual([]);
    registry.suppress(b, false); expect(registry.applicable(context())).toHaveLength(2);
  });
  it('refreshes dynamic labels and display state through a revision without a pointer move', () => {
    const registry = new HoverMenuRegistry(), ctx = context(), changed = vi.fn();
    let running = false;
    registry.register('robot', [{ ...entry('run'), label: () => running ? 'Stop Program1' : 'Run Program1',
      state: () => running ? 'active' : 'unknown' }]);
    registry.subscribe(changed); const before = registry.getSnapshot();
    expect(registry.applicable(ctx)[0]).toMatchObject({ label: 'Run Program1', displayState: 'unknown' });
    running = true; registry.changed();
    expect(registry.getSnapshot()).toBe(before + 1); expect(changed).toHaveBeenCalledOnce();
    expect(registry.applicable(ctx)[0]).toMatchObject({ label: 'Stop Program1', displayState: 'active' });
  });
  it('isolates label and state providers that throw and preserves other entries and order', () => {
    const registry = new HoverMenuRegistry();
    registry.register('bad', [{ ...entry('label'), label: () => { throw new Error('label'); } },
      { ...entry('state'), state: () => { throw new Error('state'); } }]);
    registry.register('good', ['ok', 'warn', 'error', 'active', 'unknown'].map(state => ({ ...entry(state),
      state: () => state as 'ok' | 'warn' | 'error' | 'active' | 'unknown' })));
    expect(registry.applicable(context()).map(e => e.displayState)).toEqual(['ok', 'warn', 'error', 'active', 'unknown']);
  });
  it('accepts component predicates and arbitrary predicates and filters every contribution', () => {
    const registry = new HoverMenuRegistry(); const ctx = context();
    registry.register('component', [entry('drive', c => c.nodeType === 'Drive'), entry('sensor', c => c.nodeType === 'Sensor')]);
    registry.register('plugin', [entry('selected', c => c.node === ctx.node)]);
    expect(registry.applicable(ctx).map(e => e.id)).toEqual(['component:drive', 'plugin:selected']);
    expect(registry.applicable({ ...ctx, nodeType: 'Other', node: new Object3D() })).toEqual([]);
  });

  it('replaces one provider idempotently, retains other providers and isolates stale disposers', () => {
    const registry = new HoverMenuRegistry(); const ctx = context();
    const old = registry.register('a', [entry('old')]);
    const other = registry.register('b', [entry('same')]);
    const current = registry.register('a', [entry('same')]);
    old();
    expect(registry.applicable(ctx).map(e => e.id)).toEqual(['a:same', 'b:same']);
    current(); current();
    expect(registry.applicable(ctx).map(e => e.id)).toEqual(['b:same']);
    other(); expect(registry.applicable(ctx)).toEqual([]);
  });

  it('announces registration and teardown and orders applicable entries stably', () => {
    const registry = new HoverMenuRegistry(); const changed = vi.fn(); const off = registry.subscribe(changed);
    const before = registry.getSnapshot();
    const dispose = registry.register('outside', [entry('last'), { ...entry('first'), order: 1 }, entry('also-last')]);
    expect(registry.applicable(context()).map(e => e.label)).toEqual(['first', 'last', 'also-last']);
    dispose(); dispose();
    expect(changed).toHaveBeenCalledTimes(2); expect(registry.getSnapshot()).toBe(before + 2);
    off(); registry.register('after', [entry('after')]); expect(changed).toHaveBeenCalledTimes(2);
  });

  it('isolates failing predicates without executing commands during applicability checks', () => {
    const registry = new HoverMenuRegistry(); const args = vi.fn();
    registry.register('outside', [entry('broken', () => { throw new Error('Unavailable'); }),
      { ...entry('valid'), command: { id: 'ui.panel.open', args } }]);
    expect(registry.applicable(context()).map(e => e.label)).toEqual(['valid']);
    expect(args).not.toHaveBeenCalled();
  });

  it('keeps participation separate from visibility and isolates viewer instances', () => {
    const a = {} as RVViewer; const b = {} as RVViewer;
    hoverMenuFor(a).register('outside', [{ ...entry('planner'), visibilityRule: { shownOnlyIn: ['mode:planner'] } }]);
    expect(hoverMenuFor(a)).toBe(hoverMenuFor(a));
    expect(hoverMenuFor(a).applicable({ ...context(), viewer: a })).toHaveLength(1);
    expect(hoverMenuFor(b).applicable({ ...context(), viewer: b })).toEqual([]);
  });
});

it('preserves generic text and stepper presentation, tooltips and toggle state without changing the command', () => {
  const registry = new HoverMenuRegistry(), ctx = context();
  const command = { id: 'test.session-toggle', args: () => ({ on: true }) };
  registry.register('tools', [
    { ...entry('next'), order: 30, group: 'configuration', tooltip: 'Previous point / next point', presentation: 'stepper-next', command },
    { ...entry('motion'), order: 10, group: 'motion', tooltip: 'Motion type: PTP or LIN', presentation: 'text', textOptions: ['PTP', 'LIN'], valueLabel: () => 'LIN', command },
    { ...entry('previous'), order: 20, group: 'configuration', presentation: 'stepper-previous', valueLabel: () => '1/4', command },
    { ...entry('rotate'), order: 40, toggle: true, state: () => 'active', command },
  ]);
  const shown = registry.applicable(ctx);
  expect(shown.map(e => e.id)).toEqual(['tools:motion', 'tools:previous', 'tools:next', 'tools:rotate']);
  expect(shown[0]).toMatchObject({ presentation: 'text', tooltip: 'Motion type: PTP or LIN', textOptions: ['PTP', 'LIN'] });
  expect(shown[1].valueLabel?.(ctx)).toBe('1/4');
  expect(shown[1].group).toBe(shown[2].group);
  expect(shown[3]).toMatchObject({ toggle: true, displayState: 'active' });
  for (const shownEntry of shown) expect(shownEntry.command).toBe(command);
});
