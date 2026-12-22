// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Euler, Quaternion } from 'three';
import { RVPoseSignals, samplePoseSignals, disposePoseSignals, suspendPoseSignals } from '../src/core/engine/rv-pose-signals';
import { chainToPose } from '../src/core/engine/rv-robot-pose';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { resetSlotAuthority, setSignalLiveControlled } from '../src/core/engine/rv-slot-authority';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { slotFeedbackValue } from '../src/core/engine/rv-slot-io';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { PoseSignalsPlugin } from '../src/features/pose-signals.body';
import { SimLoopFacadeImpl } from '../src/core/facades/sim-loop-facade';
import { SimulationController } from '../src/core/viewer/rv-viewer-simulation';
import type { RVViewer } from '../src/core/rv-viewer';
import { posePluginContext, poseFixture, poseRef, poseSlots } from './helpers/pose-signals-fixture';

afterEach(() => { resetSlotAuthority(); resetProblemsForTests(); vi.restoreAllMocks(); });
const sample = (f: ReturnType<typeof poseFixture>) => samplePoseSignals(f.events, 'continuous');

describe('PoseSignals physical pose and validity', () => {
  it('World/Parent/Node uses the source parent and physical mm, independently of the owner', () => {
    const f = poseFixture();
    f.parent.position.set(1, 2, 3); f.parent.scale.setScalar(0.001);
    f.parent.rotation.z = Math.PI / 2; f.source.position.set(100, 200, 300);
    f.owner.position.set(20, 30, 40); sample(f);
    expect(f.store.get('X')).toBeCloseTo(800); expect(f.store.get('Y')).toBeCloseTo(2100);
    expect(f.store.get('Z')).toBeCloseTo(3300);
    f.config.Frame = 'Parent'; f.component.reapplyConfig('Frame');
    expect(f.store.get('X')).toBeCloseTo(100); expect(f.store.get('Y')).toBeCloseTo(200);
    expect(f.store.get('C')).toBeCloseTo(0);
    f.frame.position.set(0.5, 0, 0); f.config.Frame = 'Node'; f.config.Reference = poseRef('#frame'); f.component.reapplyConfig();
    expect(f.store.get('X')).toBeCloseTo(300);
    // A placement move is observed on the next sample without recapturing any world anchor.
    f.parent.position.x += 1; sample(f); expect(f.store.get('X')).toBeCloseTo(1300);
    f.config.Source = null; f.config.Frame = 'World'; f.component.reapplyConfig();
    expect(f.store.get('X')).toBeCloseTo(20000);
    f.component.dispose();
  });

  it.each([[0, 0, 0], [20, -35, 70], [90, 0, -45], [15, 90, 40]])('shares MC_GroupReadPosition Euler XYZ convention: %j', (a, b, c) => {
    const f = poseFixture();
    const q = new Quaternion().setFromEuler(new Euler(a * Math.PI / 180, b * Math.PI / 180, c * Math.PI / 180, 'XYZ'));
    f.source.position.set(0.1, -0.2, 0.3); f.source.quaternion.copy(q); sample(f);
    // MC_GroupReadPosition's kinematics.forward uses this exact public helper.
    // R2-1 composes and normalizes local quaternions. Use the identical normalized
    // input here: at gimbal lock the raw q has lengthSq = 0.9999999999999998,
    // so its matrix m13 = 0.9999999999999998 yields asin(m13) = 89.9999987926
    // degrees instead of 90. This changes no Euler convention or test tolerance.
    const expected = chainToPose([0.1, -0.2, 0.3], q.clone().normalize().toArray());
    for (let i = 0; i < 6; i++) expect(f.store.get(poseSlots[i])).toBeCloseTo(expected[i], 10);
    f.component.dispose();
  });

  it.each([[2, 1, 1], [-1, -1, -1], [0, 0, 0], [NaN, 1, 1], [Infinity, 1, 1]])('refuses invalid scale on source AND frame ancestors: %j', (x, y, z) => {
    const f = poseFixture(); sample(f); const before = f.store.get('X');
    f.parent.scale.set(x, y, z); sample(f);
    expect(f.store.get('Valid')).toBe(false); expect(f.store.get('X')).toBe(before);
    f.parent.scale.setScalar(1); f.config.Frame = 'Node'; f.config.Reference = poseRef('#frame');
    f.frame.scale.set(x, y, z); f.component.reapplyConfig();
    expect(f.store.get('Valid')).toBe(false);
    expect(getProblems().some(p => p.code === 'pose-signals-frame-not-rigid')).toBe(true);
    f.component.dispose();
  });

  it('requires a distinct Reference, rejects non-finite pose, and publishes Active transitions', () => {
    const f = poseFixture(); f.config.Frame = 'Node'; f.component.reapplyConfig();
    expect(f.store.get('Valid')).toBe(false);
    expect(getProblems()[0].code).toBe('pose-signals-reference-missing');
    f.config.Reference = poseRef('#source'); f.component.reapplyConfig();
    expect(f.store.get('Valid')).toBe(false);
    f.config.Frame = 'World'; f.source.position.x = Infinity; f.component.reapplyConfig();
    expect(f.store.get('Valid')).toBe(false);
    f.source.position.x = 0.1; sample(f); expect(f.store.get('Valid')).toBe(true);
    f.config.Active = false; f.component.reapplyConfig('Active'); expect(f.store.get('Valid')).toBe(false);
    f.config.Active = true; f.component.reapplyConfig('Active'); expect(f.store.get('Valid')).toBe(true);
    f.component.dispose();
  });

  it.each(['world', '', 'Invalid', 99])('refuses an out-of-enum Frame without publishing a World pose: %s', Frame => {
    const f = poseFixture(); f.source.position.x = 0.1; sample(f);
    const setMany = f.store.setMany.bind(f.store), batches: Record<string, unknown>[] = [];
    const writes = vi.spyOn(f.store, 'setMany');
    writes.mockImplementation((batch, now, writer) => { batches.push({ ...batch }); setMany(batch, now, writer); });
    f.config.Frame = Frame; f.source.position.x = 0.2; f.component.reapplyConfig('Frame');
    expect(f.store.get('Valid')).toBe(false); expect(f.store.get('X')).toBe(100);
    expect(f.config.Frame).toBe(Frame); expect(batches).toEqual([{ Valid: false }]);
    expect(getProblems()[0].code).toBe('pose-signals-frame-invalid');
    for (let i = 0; i < 100; i++) sample(f);
    expect(writes).toHaveBeenCalledTimes(1);
    f.config.Frame = 'World'; f.component.reapplyConfig('Frame');
    expect(f.store.get('Valid')).toBe(true); expect(f.store.get('X')).toBe(200);
    expect(getProblems()).toEqual([]); f.component.dispose();
  });
});

describe('PoseSignals publication contract', () => {
  it('uses a single identified batch; accumulates sub-epsilon motion from the last PUBLISHED pose', () => {
    const f = poseFixture(); sample(f);
    const writes = vi.spyOn(f.store, 'setMany');
    for (let i = 1; i <= 2; i++) { f.source.position.x = i * 0.0000004; sample(f); }
    expect(writes).not.toHaveBeenCalled();
    f.source.position.x = 0.0000012; sample(f);
    expect(writes).toHaveBeenCalledTimes(1); expect(f.store.get('X')).toBeCloseTo(0.0012, 12);
    f.config.Active = false; f.component.reapplyConfig('Active');
    expect(writes).toHaveBeenCalledTimes(2);
    const writer = writes.mock.calls[0][2];
    expect(writer?.writerId).toContain('component:PoseSignals:');
    f.component.dispose();
  });

  it('live and force apply per slot; release republishes a resting value immediately', () => {
    const f = poseFixture(); f.source.position.set(0.1, 0.2, 0.3); sample(f);
    setSignalLiveControlled('X', true);
    f.store.createWriter('interface:test', 'interface').set('X', 900);
    f.store.forceSignal('A', 91);
    f.source.position.y = 0.4; f.source.rotation.x = Math.PI / 4; sample(f);
    expect(f.store.get('X')).toBe(900); expect(f.store.get('A')).toBe(91);
    expect(f.store.get('Y')).toBe(400); expect(f.store.get('Valid')).toBe(true);
    setSignalLiveControlled('X', false); expect(f.store.get('X')).toBeCloseTo(100);
    f.store.unforce('A'); expect(f.store.get('A')).toBeCloseTo(45);
    f.store.forceSignal('Valid', false); sample(f); expect(f.store.get('Valid')).toBe(false);
    f.store.unforce('Valid'); expect(f.store.get('Valid')).toBe(true);
    f.component.dispose();
  });

  it('a real standalone binding takes over, force overlays it, and unbind republishes the resting pose', () => {
    const f = poseFixture(); f.source.position.x = 0.1; sample(f);
    f.store.register('RemoteX', '__iface__/RemoteX', 900, 'PLCInputFloat');
    const manager = new SignalBindingManager(f.store, f.registry);
    // No provider registrations: the existing standalone compatibility gate
    // treats mapped slots as control, exercising its actual live transitions.
    manager.bind('Cell/owner', f.owner, { componentPath: '.', kind: 'mapped-signal',
      slot: 'X', signal: 'RemoteX', sourceKind: 'internal', direction: 'plcInput', enabled: true });
    manager.tick(0.02); sample(f);
    expect(manager.getBindingLiveness('Cell/owner', 'X', '.')).toBe('live');
    expect(f.store.get('X')).toBe(900);
    f.store.forceSignal('X', 901); manager.tick(0.02); sample(f); expect(f.store.get('X')).toBe(901);
    f.store.unforce('X'); manager.tick(0.02); sample(f); expect(f.store.get('X')).toBe(900);
    manager.unbind('Cell/owner', 'X', '.');
    expect(f.store.get('X')).toBeCloseTo(100); expect(f.store.get('Valid')).toBe(true);
    manager.dispose(); f.component.dispose();
  });

  it('reset-complete republishes after drive reset, regardless of listener registration order', () => {
    const f = poseFixture(); f.source.position.x = 1; sample(f);
    f.events.on('simulation-reset', () => { f.source.position.x = 0; });
    const writes = vi.spyOn(f.store, 'setMany');
    f.events.emit('simulation-reset'); sample(f); expect(writes).not.toHaveBeenCalled();
    f.events.emit('simulation-reset-complete');
    expect(f.store.get('X')).toBe(0); expect(f.store.get('Valid')).toBe(true);
    expect(writes).toHaveBeenCalledTimes(1);
    f.component.dispose();
  });

  it('recovers on the next tick when a real reset phase throws before reset-complete', async () => {
    const f = poseFixture(); f.source.position.x = 1; sample(f);
    const host = Object.assign(f.events, { _structuralEditHolds: () => false }) as unknown as RVViewer;
    const controller = new SimulationController(host), completed = vi.fn();
    Object.assign(host, { _runSimulationResetPhases: () => {
      f.events.emit('simulation-reset'); f.source.position.x = 0;
      sample(f); throw new Error('reset phase failed');
    } });
    f.events.on('simulation-reset-complete', completed);
    const writes = vi.spyOn(f.store, 'setMany');
    expect(() => controller.resetSimulation()).toThrow('reset phase failed');
    expect(controller.simulationResetInProgress).toBe(false);
    expect(completed).not.toHaveBeenCalled(); expect(writes).not.toHaveBeenCalled();
    await Promise.resolve(); sample(f);
    expect(f.store.get('X')).toBe(0); expect(f.store.get('Valid')).toBe(true);
    expect(writes).toHaveBeenCalledTimes(1); sample(f); expect(writes).toHaveBeenCalledTimes(1);
    f.component.dispose();
  });

  it('a Valid transition observes the new pose from the same atomic batch', () => {
    const f = poseFixture(); f.config.Active = false; f.component.reapplyConfig('Active');
    const seen: unknown[] = [];
    const off = f.store.subscribe('Valid', value => { if (value) seen.push(f.store.get('X')); });
    f.source.position.x = 0.12; f.config.Active = true; f.component.reapplyConfig('Active');
    expect(seen).toEqual([120]); off(); f.component.dispose();
  });

  it('DES/FastForward writes only invalid status and returns to continuous without a pose change', () => {
    const f = poseFixture(); sample(f);
    const batches: Record<string, unknown>[] = [];
    const setMany = f.store.setMany.bind(f.store);
    const writes = vi.spyOn(f.store, 'setMany').mockImplementation((batch, now, writer) => {
      batches.push({ ...batch }); setMany(batch, now, writer);
    });
    samplePoseSignals(f.events, 'des');
    expect(writes).toHaveBeenCalledTimes(1); expect(batches).toEqual([{ Valid: false }]);
    expect(f.store.get('Valid')).toBe(false);
    expect(getProblems()[0]).toMatchObject({ code: 'pose-signals-des-unsupported', severity: 'info' });
    for (let i = 0; i < 100; i++) { f.source.position.x++; samplePoseSignals(f.events, 'des'); }
    expect(writes).toHaveBeenCalledTimes(1); expect(f.store.get('X')).toBe(0);
    sample(f); expect(f.store.get('X')).toBe(100000); expect(f.store.get('Valid')).toBe(true);
    f.component.dispose();
  });

  it('mode events invalidate before DES can fast-forward without POST ticks, including a paused switch back', () => {
    const f = poseFixture(); let mode: 'continuous' | 'des' = 'continuous';
    const viewer = {} as RVViewer, loop = new SimLoopFacadeImpl(viewer);
    const plugin = new PoseSignalsPlugin();
    plugin.init(viewer, posePluginContext({ events: f.events, simLoop: loop, get simulationMode() { return mode; } }));
    mode = 'des'; f.events.emit('simulation-mode-changed', { mode });
    expect(f.store.get('Valid')).toBe(false);
    const writes = vi.spyOn(f.store, 'setMany');
    // FastForward advances DES event time without continuous POST callbacks.
    // The entry event has already invalidated the pose before any such work.
    f.source.position.x = 1;
    expect(writes).not.toHaveBeenCalled(); expect(f.store.get('X')).toBe(0);
    mode = 'continuous'; f.events.emit('simulation-mode-changed', { mode });
    expect(f.store.get('Valid')).toBe(true); expect(f.store.get('X')).toBe(1000);
    plugin.dispose();
  });

  it('500 resting sources produce zero store writes per tick and teardown removes all publishers', () => {
    const f = poseFixture();
    for (let i = 1; i < 500; i++) {
      const owner = f.node(`pose-${i}`); f.registry.registerSubtreeIds(owner);
      f.registry.registerNode(`Cell/pose-${i}`, owner);
      owner.userData.realvirtual.PoseSignals = { ...f.config };
      const component = new RVPoseSignals(owner);
      f.registry.register('PoseSignals', `Cell/pose-${i}`, component); component.init(f.context);
    }
    const writes = vi.spyOn(f.store, 'setMany');
    for (let i = 0; i < 3; i++) sample(f);
    expect(writes).not.toHaveBeenCalled();
    disposePoseSignals(f.events);
    expect(f.store.get('Valid')).toBe(false); expect(writes).toHaveBeenCalledTimes(500);
    for (const [batch, , writer] of writes.mock.calls) {
      expect(batch).toEqual({ Valid: false }); expect(writer?.writerId).toContain('component:PoseSignals:');
    }
    writes.mockClear(); f.source.position.x = 1; sample(f);
    expect(writes).not.toHaveBeenCalled();
  });

  it('unwired feedback slots remain bindable through standard SlotIO', () => {
    const f = poseFixture(); f.config.X = null; f.source.position.x = 0.125;
    f.component.reapplyConfig('X');
    expect(slotFeedbackValue(f.component, 'X')).toBe(125);
    f.component.dispose(); expect(slotFeedbackValue(f.component, 'X')).toBeUndefined();
  });

  it('deactivation suspends current and late-added components; reactivation resolves fresh objects', () => {
    const f = poseFixture(); suspendPoseSignals(f.events, true);
    expect(f.store.get('Valid')).toBe(false);
    f.source.position.x = 0.2; sample(f); expect(f.store.get('X')).toBe(0);
    const owner = f.node('late'); f.registry.registerSubtreeIds(owner); f.registry.registerNode('Cell/late', owner);
    owner.userData.realvirtual.PoseSignals = { ...f.config };
    const late = new RVPoseSignals(owner); late.init(f.context);
    expect(f.store.get('Valid')).toBe(false);
    expect(f.store.get('X')).toBe(0);
    suspendPoseSignals(f.events, false); expect(f.store.get('X')).toBe(200);
    expect(f.store.get('Valid')).toBe(true);
    suspendPoseSignals(f.events, true); disposePoseSignals(f.events); sample(f);
    expect(f.store.get('Valid')).toBe(false);
    expect(f.store.get('X')).toBe(200);
  });

  it('reactivating after a disabled mode switch into DES never publishes an intermediate continuous pose', async () => {
    const f = poseFixture(); let mode: 'continuous' | 'des' = 'continuous';
    const viewer = {} as RVViewer, loop = new SimLoopFacadeImpl(viewer), plugin = new PoseSignalsPlugin();
    plugin.init(viewer, posePluginContext({ events: f.events, simLoop: loop, whenSceneReady: async () => {},
      get simulationMode() { return mode; } }));
    plugin.onDeactivate(); mode = 'des'; f.source.position.x = 1;
    const batches: Record<string, unknown>[] = [], setMany = f.store.setMany.bind(f.store);
    vi.spyOn(f.store, 'setMany').mockImplementation((batch, now, writer) => { batches.push({ ...batch }); setMany(batch, now, writer); });
    await plugin.onActivate();
    expect(batches).toEqual([{ Valid: false }]); expect(f.store.get('X')).toBe(0);
    plugin.dispose();
  });

  it('a new model instance republishes with the current host mode instead of inheriting DES or an old cache', () => {
    const f = poseFixture(); let mode: 'continuous' | 'des' = 'continuous';
    const viewer = {} as RVViewer, loop = new SimLoopFacadeImpl(viewer), plugin = new PoseSignalsPlugin();
    plugin.init(viewer, posePluginContext({ events: f.events, simLoop: loop, get simulationMode() { return mode; } }));
    mode = 'des'; f.events.emit('simulation-mode-changed', { mode });
    f.events.emit('model-cleared'); expect(f.component.Source).toBeNull();
    mode = 'continuous'; f.source.position.x = 1;
    const replacement = new RVPoseSignals(f.owner);
    f.registry.register('PoseSignals', 'Cell/owner', replacement); replacement.init(f.context);
    expect(f.store.get('X')).toBe(1000); expect(f.store.get('Valid')).toBe(true);
    plugin.dispose();
  });
});

describe('PoseSignals teardown validity', () => {
  const teardown = (f: ReturnType<typeof poseFixture>, action: string) => {
    if (action === 'suspend') f.component.setSuspended(true);
    else if (action === 'owner removal') f.events.emit('layout-content-removed', { root: f.owner } as never);
    else if (action === 'owner ancestor removal') f.events.emit('layout-content-removed', { root: f.root } as never);
    else f.component.dispose();
  };

  it.each(['suspend', 'dispose', 'owner removal', 'owner ancestor removal'])('%s publishes only invalid status once, before releasing slots', action => {
    const f = poseFixture(); f.source.position.x = 0.125; sample(f);
    const seen: unknown[] = [], off = f.store.subscribe('Valid', value => {
      seen.push([value, slotFeedbackValue(f.component, 'Valid'), f.store.get('X')]);
    });
    const writes = vi.spyOn(f.store, 'setMany');
    teardown(f, action);
    expect(f.store.get('Valid')).toBe(false); expect(f.store.get('X')).toBe(125);
    expect(seen).toEqual([[false, true, 125]]);
    expect(writes).toHaveBeenCalledTimes(1); expect(writes.mock.calls[0][0]).toEqual({ Valid: false });
    expect(writes.mock.calls[0][2]?.writerId).toBe('component:PoseSignals:Cell/owner');
    teardown(f, action); f.component.dispose(); sample(f);
    expect(writes).toHaveBeenCalledTimes(1); off();
  });

  it.each(['suspend', 'dispose', 'owner removal'])('%s leaves a live or forced Valid value with its authority', action => {
    for (const authority of ['live', 'force']) {
      const f = poseFixture();
      if (authority === 'live') {
        setSignalLiveControlled('Valid', true);
        f.store.createWriter('interface:test', 'interface').set('Valid', true);
      } else f.store.forceSignal('Valid', true);
      const writes = vi.spyOn(f.store, 'setMany');
      teardown(f, action); expect(f.store.get('Valid')).toBe(true); expect(writes).not.toHaveBeenCalled();
      f.component.dispose();
      if (authority === 'live') setSignalLiveControlled('Valid', false);
      else f.store.unforce('Valid');
      expect(writes).not.toHaveBeenCalled();
    }
  });

  it('suspension invalidates an unwired feedback slot and reactivation republishes immediately', () => {
    const f = poseFixture(); f.config.Valid = null; f.component.reapplyConfig('Valid');
    expect(slotFeedbackValue(f.component, 'Valid')).toBe(true);
    const writes = vi.spyOn(f.store, 'setMany');
    f.component.setSuspended(true);
    expect(slotFeedbackValue(f.component, 'Valid')).toBe(false); expect(writes).not.toHaveBeenCalled();
    f.component.setSuspended(false); expect(slotFeedbackValue(f.component, 'Valid')).toBe(true);
    f.component.dispose();
  });

  it.each(['component first', 'plugin first'])('model clear releases publishers without writing to the retired store (%s)', order => {
    const f = poseFixture(), viewer = {} as RVViewer, plugin = new PoseSignalsPlugin();
    if (order === 'plugin first') f.component.dispose();
    plugin.init(viewer, posePluginContext({ events: f.events, simLoop: new SimLoopFacadeImpl(viewer), simulationMode: 'continuous' }));
    if (order === 'plugin first') {
      const replacement = new RVPoseSignals(f.owner);
      f.registry.register('PoseSignals', 'Cell/owner', replacement); replacement.init(f.context);
    }
    const writes = vi.spyOn(f.store, 'setMany');
    f.events.emit('model-cleared'); sample(f);
    expect(writes).not.toHaveBeenCalled();
    // This fixture retains the old store only to observe that clearing never writes it.
    expect(f.store.get('Valid')).toBe(true); plugin.dispose(); expect(writes).not.toHaveBeenCalled();
  });
});

describe('PoseSignals address lifecycle', () => {
  it.each(['source', 'reference', 'both'] as const)('removing only %s releases exactly the departed side and reports its pending code', async side => {
    const f = poseFixture(); f.config.Frame = 'Node'; f.config.Reference = poseRef('#frame'); f.component.reapplyConfig();
    const stored = JSON.stringify(f.config), removed = side === 'source' ? f.source : f.frame;
    if (side === 'both') { f.frame.add(f.source); f.events.emit('editor-structure-changed', {} as never); }
    f.events.emit('layout-content-removed', { root: removed } as never);
    expect(f.store.get('Valid')).toBe(false);
    expect(f.component.Source).toBe(side === 'reference' ? f.source : null);
    expect(f.component.Reference).toBe(side === 'source' ? f.frame : null);
    expect(getProblems()[0]).toMatchObject({ code: side === 'reference' ? 'pose-signals-reference-pending' : 'pose-signals-source-pending',
      severity: 'info', quiet: true });
    expect(JSON.stringify(f.config)).toBe(stored);
    f.registry.unregisterSubtree(removed); removed.removeFromParent(); await Promise.resolve();
    expect(f.store.get('Valid')).toBe(false);
    // A lasting refusal still warns and may open the panel.
    expect(getProblems()[0]).toMatchObject({ code: side === 'reference' ? 'pose-signals-reference-missing' : 'pose-signals-source-missing',
      severity: 'warning' });
    expect(getProblems()[0].quiet).toBeFalsy();
    expect(f.component.Source).toBe(side === 'reference' ? f.source : null);
    expect(f.component.Reference).toBe(side === 'source' ? f.frame : null);
    f.component.dispose();
  });

  it('field-change events refresh only the PoseSignals instance on the edited node', () => {
    const f = poseFixture(), owner = f.node('other-owner');
    owner.userData.realvirtual.PoseSignals = { ...f.config };
    f.registry.registerSubtreeIds(owner); f.registry.registerNode('Cell/other-owner', owner);
    const other = new RVPoseSignals(owner); other.init(f.context);
    const first = vi.spyOn(f.component, 'sample'), second = vi.spyOn(other, 'sample');
    f.events.emit('component-field-changed', { nodePath: 'Cell/source', componentType: 'Drive', fieldName: 'Speed' });
    f.events.emit('component-field-changed', { nodePath: 'Cell/owner', componentType: 'Drive', fieldName: 'Speed' });
    expect(first).not.toHaveBeenCalled(); expect(second).not.toHaveBeenCalled();
    f.config.Active = false;
    f.events.emit('component-field-changed', { nodePath: 'Cell/owner', componentType: 'PoseSignals', fieldName: 'Active' });
    expect(first).toHaveBeenCalledTimes(1); expect(second).not.toHaveBeenCalled();
    expect(f.store.get('Valid')).toBe(false);
    f.events.emit('component-field-changed', { nodePath: 'Cell/other-owner', componentType: 'PoseSignals', fieldName: 'Frame' });
    expect(first).toHaveBeenCalledTimes(1); expect(second).toHaveBeenCalledTimes(1);
    f.component.dispose(); other.dispose();
  });
  it('nested occurrence: pending -> resolved, socket removal -> invalid immediately, swap -> same address, disabled -> enabled', async () => {
    const f = poseFixture();
    const placement = f.node('placement'); setAssetReference(placement, { assetId: 'outer' });
    f.registry.registerSubtreeIds(placement);
    f.config.Source = poseRef('placement/socket#tcp'); f.component.reapplyConfig('Source');
    expect(f.store.get('Valid')).toBe(false);
    // Nested placement still loading: quiet readiness note, the Problems panel must not open by itself.
    expect(getProblems()[0]).toMatchObject({ code: 'pose-signals-source-pending', severity: 'info', quiet: true });
    const socket = f.node('socket', placement); setAssetReference(socket, { assetId: 'tool' });
    f.registry.registerOccurrence(placement, 'placement');
    const tcp = f.node('tcp', socket); tcp.position.x = 0.2;
    f.registry.registerOccurrence(socket, 'placement/socket');
    f.root.traverse(n => f.registry.registerNode(`Cell/${n.name}`, n));
    f.events.emit('socket-swap-completed', {} as never);
    expect(f.store.get('Valid')).toBe(true); expect(f.store.get('X')).toBe(200);
    f.events.emit('layout-content-removed', { root: tcp } as never);
    expect(f.store.get('Valid')).toBe(false);
    expect(f.component.Source).toBeNull(); expect(f.component.Reference).toBeNull();
    f.registry.unregisterSubtree(tcp); socket.remove(tcp); await Promise.resolve();
    expect(f.store.get('Valid')).toBe(false);
    const replacement = f.node('tcp', socket); replacement.position.x = 0.4;
    f.registry.registerSubtreeIds(replacement); f.registry.registerNode('Cell/replacement', replacement);
    f.events.emit('socket-swap-completed', {} as never);
    expect(f.store.get('X')).toBe(400); expect(f.store.get('Valid')).toBe(true);
    setAssetReference(socket, { assetId: 'tool', enabled: false });
    f.events.emit('editor-structure-changed', {} as never);
    expect(f.store.get('Valid')).toBe(false);
    expect(getProblems()[0]).toMatchObject({ code: 'pose-signals-source-disabled', severity: 'warning' });
    setAssetReference(socket, { assetId: 'tool', enabled: true });
    f.events.emit('placements-materialized', {} as never); expect(f.store.get('Valid')).toBe(true);
    const stored = JSON.stringify(f.config.Source);
    f.events.emit('model-cleared'); replacement.position.x = 5; sample(f);
    expect(f.store.get('X')).toBe(400); expect(JSON.stringify(f.config.Source)).toBe(stored);
  });

  it('keeps missing/ambiguous references verbatim and never resolves by display name or path', () => {
    const f = poseFixture();
    for (const reason of ['missing', 'ambiguous'] as const) {
      const raw = { type: 'ComponentReference', unresolvedPath: 'source', componentType: '', reason };
      f.config.Source = raw; f.component.reapplyConfig('Source');
      expect(f.store.get('Valid')).toBe(false); expect(f.config.Source).toBe(raw);
      expect(getProblems()[0].code).toBe(`pose-signals-source-${reason}`);
    }
    f.config.Source = { type: 'ComponentReference', path: 'Cell/source', componentType: '' };
    f.component.reapplyConfig('Source'); expect(f.store.get('Valid')).toBe(false);
    f.component.dispose();
  });
});
