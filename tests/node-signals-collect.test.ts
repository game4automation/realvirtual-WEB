// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { scanPlcSignalUsages } from '@rv-private/plc/rv-plc-runtime';
import { collectNodeSignals, resolveSignalAnchor } from '../src/features/selection-signals.collect';
import { registerPlcRuntime } from '../src/core/plc-control';
import { buildSignalUsageIndex, SignalUsageService, type SignalUsage } from '../src/core/engine/rv-signal-usage-index';
import { usagesUnder } from '../src/core/engine/rv-signal-usage-under';
import { nodeSignalsFixture } from './helpers/node-signals-fixture';
import '../src/core/engine/rv-drive-simple';

const services: SignalUsageService[] = [];
function fixture() { const f = nodeSignalsFixture(); services.push(f.signalUsage); return f; }
const ref = (path: string) => ({ type: 'ComponentReference', path, componentType: 'realvirtual.PLCOutputBool' });

beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['signals.placementLocal', 'hierarchy.selectionSignals']));
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
  registerPlcRuntime(null);
  vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe('carrier index', () => {
  it('uses path boundaries and the PLC carrier, and caches until invalidated', async () => {
    const usages: SignalUsage[] = [
      { kind: 'component-field', signal: 'One', label: 'at', nodePath: 'A/B', resolved: true },
      { kind: 'operator-panel', signal: 'Two', label: 'child', nodePath: 'A/B/Panel', resolved: true },
      { kind: 'plc-program', signal: 'Remote', label: 'PLC', nodePath: 'Outside', plcProgramPath: 'A/B/PLC', resolved: true },
      { kind: 'component-field', signal: 'Other', label: 'sibling', nodePath: 'A/BC', resolved: true },
      { kind: 'plc-program', signal: 'Outside', label: 'wrong carrier', nodePath: 'A/B', plcProgramPath: 'Outside', resolved: true },
      { kind: 'historian', signal: 'Unlocated', label: 'global', resolved: true },
    ];
    const service = new SignalUsageService(); services.push(service);
    service.registerProvider('fixture', { collect: sink => usages.forEach(u => sink.add(u)) });
    await Promise.resolve();
    const first = usagesUnder(service.index, 'A/B');
    expect(first.map(u => u.signal).sort()).toEqual(['One', 'Remote', 'Two']);
    expect(usagesUnder(service.index, 'A/B')).toBe(first);
    usages.push({ kind: 'binding', signal: 'New', label: 'new', nodePath: 'A/B/New', resolved: true });
    service.invalidate();
    expect(usagesUnder(service.index, 'A/B')).not.toBe(first);
    expect(usagesUnder(service.index, 'A/B').map(u => u.signal)).toContain('New');
    expect(usagesUnder(buildSignalUsageIndex([]), 'missing')).toEqual([]);
  });
});

describe('node signals (T2, T2b, T3)', () => {
  it('deduplicates signal nodes and slots while retaining every component and field usage', () => {
    const f = fixture();
    const station = f.add('Station', f.root, { LayoutObject: {} });
    const signal = f.signal('Run', station, 'Station.Run');
    f.signal('Spare', station, 'Station.Spare', 'PLCInputInt');
    f.signal('Unused', f.root);
    f.add('Drive1', station, { Drive_Simple: { Forward: ref('Scene/Station/Run'), Backward: ref('Scene/Station/Run') } });
    f.add('Drive2', station, { Drive_Simple: { Forward: ref('Scene/Station/Run') } });
    const result = collectNodeSignals(f.viewer, resolveSignalAnchor(f.viewer, station));
    expect(result.entries.map(e => e.name).sort()).toEqual(['Station.Run', 'Station.Spare']);
    const run = result.entries.find(e => e.name === 'Station.Run')!;
    expect(run).toMatchObject({ nodePath: f.registry.getPathForNode(signal), direction: 'PLCOutput', plcType: 'bool', value: false, forced: false });
    expect(run.usages).toHaveLength(3);
    expect(run.usages).toEqual(expect.arrayContaining([
      { kind: 'slot', carrierPath: 'Scene/Station/Drive1', component: 'Drive_Simple', field: 'Forward' },
      { kind: 'slot', carrierPath: 'Scene/Station/Drive1', component: 'Drive_Simple', field: 'Backward' },
      { kind: 'slot', carrierPath: 'Scene/Station/Drive2', component: 'Drive_Simple', field: 'Forward' },
    ]));
    expect(result.entries.find(e => e.name === 'Station.Spare')).toMatchObject({ usages: [], direction: 'PLCInput', plcType: 'int' });
  });

  it('resolves two placed panels locally, explicit / names globally and missing locals as unresolved', () => {
    const f = fixture();
    f.signal('Start', f.root); f.signal('Missing', f.root);
    for (const name of ['Station1', 'Station2']) {
      const station = f.add(name, f.root, { LayoutObject: {} });
      f.signal('Start', station, `${name}.Start`);
      const panel = f.add('Panel', station, { WebOperatorPanel: { Config: JSON.stringify({
        version: 1, id: `op-${name}`, title: name, selectors: [], estops: [], stackLight: [], status: [],
        buttons: [{ row: 1, col: 1, label: 'Local', signal: 'Start' }, { row: 1, col: 2, label: 'Global', signal: '/Start' },
          { row: 1, col: 3, label: 'Missing', signal: 'Missing' }],
      }) } });
      const result = collectNodeSignals(f.viewer, resolveSignalAnchor(f.viewer, station));
      expect(result.entries.map(e => e.name).sort()).toEqual(['Start', `${name}.Missing`, `${name}.Start`].sort());
      expect(result.entries.find(e => e.name === `${name}.Start`)).toMatchObject({ value: false, usages: [{ kind: 'panel' }] });
      expect(result.entries.find(e => e.name === 'Start')).toMatchObject({ value: false, usages: [{ kind: 'panel' }] });
      expect(result.entries.find(e => e.name === `${name}.Missing`)).toMatchObject({ unresolved: true, forced: false });
      expect(result.entries.find(e => e.name === `${name}.Missing`)).not.toHaveProperty('value');
      expect(result.entries.some(e => e.name === 'Missing')).toBe(false);
      const deep = collectNodeSignals(f.viewer, resolveSignalAnchor(f.viewer, panel));
      expect(deep.anchor.path).toBe('Scene/' + name + '/Panel');
      expect(deep.entries.map(e => e.name).sort()).toEqual(['Start', name + '.Start', name + '.Missing'].sort());
      expect(deep.entries.find(e => e.name === name + '.Missing')?.unresolved).toBe(true);
    }
  });

  it.each([true, false])('keeps metadata and binding store names while scoping panels (local Start: %s)', localStart => {
    const f = fixture();
    f.signal('Remote', f.root); f.signal('Start', f.root);
    const station = f.add('Station', f.root, { LayoutObject: {},
      SignalLinks: { Mappings: [{ carrierSignalName: 'PLC.Run' }] } });
    f.signal('Remote', station, 'Station.Remote');
    if (localStart) f.signal('Start', station, 'Station.Start');
    f.signalStore.register('PLC.Run', '__iface__/PLC.Run', true, 'PLCOutputBool');
    f.add('Metadata', station, { RuntimeMetadata: { content: '<signal>Remote</signal>' } });
    f.add('Drive', station);
    f.signalUsage.registerProvider('binding', { collect: sink => sink.add({
      kind: 'binding', signal: 'PLC.Run', label: 'external binding', resolved: true, byName: true,
      nodePath: 'Scene/Station/Drive', componentType: 'Drive_Simple', field: 'Forward',
    }) });
    f.add('Panel', station, { WebOperatorPanel: { Config: JSON.stringify({
      version: 1, id: 'op-station', title: 'Station', selectors: [], estops: [], stackLight: [], status: [],
      buttons: [{ row: 1, col: 1, label: 'Start', signal: 'Start' }],
    }) } });
    const result = collectNodeSignals(f.viewer, resolveSignalAnchor(f.viewer, station));
    expect(result.entries.map(e => e.name).sort()).toEqual(['PLC.Run', 'Remote', 'Station.Remote', 'Station.Start']);
    expect(result.entries.find(e => e.name === 'Remote')).toMatchObject({ value: false,
      usages: [{ kind: 'field', carrierPath: 'Scene/Station/Metadata', component: 'RuntimeMetadata', field: 'content' }] });
    expect(result.entries.find(e => e.name === 'Station.Remote')!.usages).toEqual([]);
    const binding = result.entries.find(e => e.name === 'PLC.Run')!;
    expect(binding).toMatchObject({ value: true, usages: expect.arrayContaining([
      expect.objectContaining({ kind: 'slot', carrierPath: 'Scene/Station/Drive' }),
      expect.objectContaining({ kind: 'slot', component: 'SignalLinks' }),
    ]) });
    expect(binding.unresolved).toBeUndefined();
    const start = result.entries.find(e => e.name === 'Station.Start')!;
    expect(start.usages).toMatchObject([{ kind: 'panel' }]);
    if (localStart) {
      expect(start).toMatchObject({ value: false });
      expect(start.unresolved).toBeUndefined();
    } else {
      expect(start).toMatchObject({ unresolved: true });
      expect(start).not.toHaveProperty('value');
    }
  });

  it('collects only its own subtree for an unregistered geometry node outside a placement', () => {
    const f = fixture();
    f.signal('Remote', f.root);
    const station = f.add('Station', f.root, { LayoutObject: {} });
    f.add('Metadata', station, { RuntimeMetadata: { content: '<signal>Remote</signal>' } });
    const geometry = new Object3D(); geometry.name = 'Geometry'; f.root.add(geometry);
    f.signal('Own', geometry);
    const anchor = resolveSignalAnchor(f.viewer, geometry);
    expect(anchor).toMatchObject({ path: '', reason: 'node' });
    expect(collectNodeSignals(f.viewer, anchor).entries).toMatchObject([{ name: 'Own', usages: [] }]);
    expect(collectNodeSignals(f.viewer, anchor).entries).toHaveLength(1);
  });

  it('uses PLC binding names including a global @signal outside the station and a missing local', () => {
    const f = fixture();
    const station = f.add('Station', f.root, { LayoutObject: {} });
    const program = f.add('PLC', station, { PLCProgram: {} });
    f.signal('External', f.root); f.signal('Unused', f.root); f.signal('Missing', f.root);
    f.signal('Start', station, 'Station.Start');
    const source = { path: 'Scene/Station/PLC', name: 'PLC', node: program,
      code: 'VAR_EXTERNAL\n  Start : BOOL;\n  Remote : BOOL; (* @signal: External *)\n  Missing : BOOL;\nEND_VAR\nRemote := Start OR Missing;' };
    registerPlcRuntime({ programs: () => [], program: () => null, conflicts: () => [], getSignalUsages: () => scanPlcSignalUsages(source) });
    const result = collectNodeSignals(f.viewer, resolveSignalAnchor(f.viewer, program));
    expect(result.entries.map(e => e.name).sort()).toEqual(['External', 'Station.Missing', 'Station.Start']);
    expect(result.entries.find(e => e.name === 'External')).toMatchObject({ value: false,
      usages: expect.arrayContaining([expect.objectContaining({ kind: 'plc', carrierPath: 'Scene/Station/PLC', written: true })]) });
    expect(result.entries.find(e => e.name === 'Station.Missing')).toMatchObject({ unresolved: true });
  });

  it('never replaces an unresolved stored reference with a global namesake', () => {
    const f = fixture();
    f.signal('Missing', f.root);
    const station = f.add('Station', f.root, { LayoutObject: {} });
    f.signalUsage.registerProvider('unresolved', { collect: sink => sink.add({ kind: 'component-field', signal: 'Missing',
      label: 'Drive', nodePath: 'Scene/Station', signalPath: 'Scene/Station/Signals/Missing', resolved: false }) });
    const result = collectNodeSignals(f.viewer, resolveSignalAnchor(f.viewer, station));
    expect(result.entries).toMatchObject([{ name: 'Missing', unresolved: true, forced: false }]);
    expect(result.entries[0]).not.toHaveProperty('value');
  });

  it('keeps an already resolved legacy reference key while resolving raw string fields locally', () => {
    const f = fixture();
    f.signal('Start', f.root);
    const station = f.add('Station', f.root, { LayoutObject: {} });
    const signal = f.signal('Start', station, 'Station.Start');
    f.add('Sensor', station, { WebSensor: { SignalBool: 'Start' } });
    f.signalUsage.registerProvider('legacy-reference', { collect: sink => sink.add({
      kind: 'component-field', signal: 'Station.Start', label: 'legacy', resolved: true, byName: true,
      nodePath: 'Scene/Station', signalPath: f.registry.getPathForNode(signal)!,
    }) });
    const result = collectNodeSignals(f.viewer, resolveSignalAnchor(f.viewer, station));
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toMatchObject({ name: 'Station.Start', value: false });
    expect(result.entries[0].usages).toHaveLength(2);
  });

  it('reads bool/int/float/text types without coercing values', () => {
    const f = fixture(); const station = f.add('Station');
    for (const [name, type] of [['B', 'PLCInputBool'], ['I', 'PLCOutputInt'], ['F', 'PLCInputFloat'], ['T', 'PLCOutputText']]) f.signal(name, station, name, type);
    expect(collectNodeSignals(f.viewer, resolveSignalAnchor(f.viewer, station)).entries.map(e => [e.name, e.plcType, e.value]))
      .toEqual([['B', 'bool', false], ['I', 'int', 0], ['F', 'float', 0], ['T', 'text', '']]);
  });

  it('caches structure, reads current force state and rebuilds after invalidation', async () => {
    const f = fixture(); const station = f.add('Station');
    f.signal('Value', station);
    await Promise.resolve();
    const traverse = vi.spyOn(station, 'traverse');
    const anchor = resolveSignalAnchor(f.viewer, station);
    const first = collectNodeSignals(f.viewer, anchor);
    f.signalStore.forceSignal('Value', true);
    expect(collectNodeSignals(f.viewer, anchor).entries[0]).toMatchObject({ value: true, forced: true });
    f.signalStore.unforce('Value');
    expect(collectNodeSignals(f.viewer, anchor).entries[0].forced).toBe(false);
    expect(traverse).toHaveBeenCalledTimes(1);
    first.entries[0].usages.push({ kind: 'field', carrierPath: 'foreign mutation' });
    expect(collectNodeSignals(f.viewer, anchor).entries[0].usages).toEqual([]);
    f.signal('Added', station);
    expect(collectNodeSignals(f.viewer, anchor).entries).toHaveLength(2);
    expect(traverse).toHaveBeenCalledTimes(2);
  });
});
