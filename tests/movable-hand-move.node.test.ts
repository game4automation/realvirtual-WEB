// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Vector3 } from 'three';
import { checkMovableDraggable, HandMoveError, moveMovable, MovableHandDrag, refreshHandMoveOwnership, requireMovable, resetMovable } from '../src/core/engine/rv-hand-move';
import { setRemoteOwnershipActive } from '../src/core/engine/rv-slot-authority';
import { clearHandMoveCursor, handMoveCursor, setHandMoveCursor, setHandMoveDragCursor } from '../src/core/engine/rv-hand-move-cursor';
import { movableFixture } from './helpers/movable-hand-fixture';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMovableCommandsRegistered } from '../src/core/hmi/movable-command-descriptors';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { modelEditEpoch } from '../src/core/engine/rv-model-edit-epoch';
import { macroBookOf, MacroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

const fixtures: ReturnType<typeof movableFixture>[] = [];
function fixture() { const s = movableFixture(); fixtures.push(s); return s; }
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['movable.handMove']));
afterEach(() => { for (const s of fixtures.splice(0)) s.dispose(); setRemoteOwnershipActive(false); vi.unstubAllGlobals(); });
const move = (s: ReturnType<typeof fixture>, positionMm: number[]) => moveMovable(requireMovable(s.node, s.asViewer()), s.asViewer(), { positionMm });

describe('Movable runtime engine and generic command door', () => {
  it('permits DESManager on the export root and stops at a placement root', () => {
    const s = fixture(); s.root.userData.realvirtual = { DESManager: {} };
    expect(checkMovableDraggable(s.node, s.asViewer())).toBeNull();
    s.registry.registerScopeNames(s.node, []); s.root.userData.realvirtual = { Drive: {} };
    expect(checkMovableDraggable(s.node, s.asViewer())).toBeNull();
  });
  it('refuses a null mode and a missing mode registry', () => {
    const s = fixture();
    Object.assign(s.viewer.modes, { activeMode: null });
    expect(checkMovableDraggable(s.node, s.asViewer())?.code).toBe('movable-mode');
    Object.assign(s.viewer, { modes: null });
    expect(checkMovableDraggable(s.node, s.asViewer())?.code).toBe('movable-mode');
  });
  it('applies axes and snap in a rotated parent frame and reports world-frame results', () => {
    const s = fixture(); s.root.rotation.y = Math.PI / 2; s.root.position.set(2, 0, 3); s.root.updateMatrixWorld(true);
    s.movable.SnapMm = 10;
    move(s, [23, 0, 47]);
    expect(s.node.position.toArray()).toEqual([0.02, 0, 0.05]);
    const expected = new Vector3(0.02, 0, 0.05).applyMatrix4(s.root.matrixWorld).multiplyScalar(1000);
    expect(moveMovable(requireMovable(s.node, s.asViewer()), s.asViewer(), { positionMm: expected.toArray(), frame: 'world' }).positionMm)
      .toEqual([2050, 0, 2980]);
    expect(() => move(s, [20, 1, 50])).toThrow('locked');
  });
  it.each([{ position: [NaN, 0, 0] }, { position: [Infinity, 0, 0] }, { position: [1, 2] }])('refuses non-finite or malformed position $position', ({ position }) => {
    const s = fixture(); expect(() => move(s, position)).toThrow('three finite');
    expect(s.node.position.lengthSq()).toBe(0);
  });
  it.each(['Drive', 'FreeBody', 'MU', 'DESParticipant', 'KinematicMechanism', 'KinematicJoint', 'MechanismBody'])('refuses %s at the node and its ancestor', type => {
    for (const ancestor of [false, true]) {
      const s = fixture(); (ancestor ? s.root : s.node).userData.realvirtual = { [type]: {} };
      expect(checkMovableDraggable(s.node, s.asViewer())?.code).toBe('movable-not-free');
    }
  });
  it('refuses a non-descendant mechanism follower, including nested groups', () => {
    const s = fixture(), link = new Object3D(), intermediate = new Object3D();
    link.userData.realvirtual = { Kinematic: { IntegrateGroupEnable: true, GroupName: 'A' } };
    intermediate.userData.realvirtual = { Group: { GroupName: 'A' }, Kinematic: { IntegrateGroupEnable: true, GroupName: 'B' } };
    s.node.userData.realvirtual = { Group: { GroupName: 'B' } };
    s.root.add(link, intermediate); s.registry.registerNode('Cell/link', link); s.registry.registerNode('Cell/intermediate', intermediate);
    s.registry.register('KinematicMechanism', 'Cell', { links: [link] }); refreshHandMoveOwnership(s.asViewer());
    expect(checkMovableDraggable(s.node, s.asViewer())?.code).toBe('movable-not-free');
  });
  it('refuses editor, disabled, remote, detached and scaled parent states', () => {
    const s = fixture();
    s.viewer.modes.activeMode = 'editor'; expect(checkMovableDraggable(s.node, s.asViewer())?.code).toBe('movable-mode');
    s.viewer.modes.activeMode = 'hmi'; s.movable.Enabled = false; expect(checkMovableDraggable(s.node, s.asViewer())?.code).toBe('movable-disabled');
    s.movable.Enabled = true; setRemoteOwnershipActive(true); expect(checkMovableDraggable(s.node, s.asViewer())?.code).toBe('movable-remote');
    setRemoteOwnershipActive(false); s.viewer.runtime.state = 'detached'; expect(checkMovableDraggable(s.node, s.asViewer())?.code).toBe('movable-mode');
    s.viewer.runtime.state = 'paused'; expect(checkMovableDraggable(s.node, s.asViewer())).toBeNull();
    s.root.scale.setScalar(2); expect(checkMovableDraggable(s.node, s.asViewer())?.code).toBe('movable-scaled-parent');
  });
  it.each(['remote', 'mode', 'disabled', 'removal', 'owner'])('rechecks %s before writing and restores the drag-start full pose', kind => {
    const s = fixture(), start = s.node.position.clone(), rotation = s.node.quaternion.clone();
    const drag = new MovableHandDrag(requireMovable(s.node, s.asViewer()), s.asViewer()); drag.move(new Vector3(0.2, 0, 0.3));
    if (kind === 'remote') setRemoteOwnershipActive(true);
    if (kind === 'mode') s.viewer.modes.activeMode = 'editor';
    if (kind === 'disabled') s.movable.Enabled = false;
    if (kind === 'removal') s.root.remove(s.node);
    if (kind === 'owner') s.root.userData.realvirtual = { Drive: {} };
    expect(() => drag.move(new Vector3(0.5, 0, 0.5))).toThrow(HandMoveError);
    expect(s.node.position.equals(start)).toBe(true); expect(s.node.quaternion.equals(rotation)).toBe(true);
  });
  it('restores position and rotation with ResetOnStop:false independently of locked axes', () => {
    const s = fixture(); const home = s.movable.homeQuaternion;
    move(s, [200, 0, 400]); s.node.rotation.set(0.2, 0.4, 0.6); s.movable.Axes = 'Y';
    resetMovable(requireMovable(s.node, s.asViewer()), s.asViewer());
    expect(s.movable.ResetOnStop).toBe(false); expect(s.node.position.lengthSq()).toBe(0); expect(s.node.quaternion.equals(home)).toBe(true);
  });
  it('discovers both sim commands before loading and executes move/reset through the registry', async () => {
    const s = fixture(), commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    expect(s.features.isActive('movable')).toBe(false);
    for (const d of commands.list()) { expect(commandClassOf(d)).toBe('sim'); expect(d.macro).toBe(false); expect(d.undoLabel).toBeUndefined(); }
    const epoch = modelEditEpoch(), data = JSON.stringify(s.node.userData);
    const args = { path: 'Cell/drag_crate', positionMm: [220, 0, 410] };
    const lookup = vi.spyOn(s.registry, 'findNodeForUser');
    const result = await commands.execute('movable.move', args, { viewer: s.asViewer(), origin: 'mcp' });
    expect(result).toEqual({ ok: true, value: { positionMm: [220, 0, 410], rotationDeg: [0, 0, 0], frame: 'parent' } });
    expect(lookup).toHaveBeenCalledTimes(1); expect(s.loads()).toBe(1);
    expect(modelEditEpoch()).toBe(epoch); expect(JSON.stringify(s.node.userData.realvirtual)).toBe(JSON.stringify(JSON.parse(data).realvirtual));
    expect((await commands.execute('movable.reset', { path: args.path }, { viewer: s.asViewer(), origin: 'mcp' })).ok).toBe(true);
    expect(s.node.position.lengthSq()).toBe(0);
  });
  it('gates gesture and command with the same development release decision', async () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const s = fixture(), commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    expect(checkMovableDraggable(s.node, s.asViewer())?.code).toBe('unavailable');
    expect(await commands.execute('movable.move', { path: 'Cell/drag_crate', positionMm: [1, 0, 0] }, { viewer: s.asViewer(), origin: 'mcp' }))
      .toMatchObject({ ok: false, kind: 'unavailable' });
    expect(s.loads()).toBe(0);
  });
  it('records no macro line or document/history work through the real MCP execution wrapper', async () => {
    const s = fixture(), commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    const doc = { changeSeq: 0, whenIdle: vi.fn(async () => {}), onHistoryChange: vi.fn(() => () => {}), markCoalesceFloor: () => () => {}, markMetaDirty: vi.fn() };
    const recorder = new MacroRecorder(), book = macroBookOf(doc); recorder.start(doc, book, 'Runtime', { name: 'Cell' });
    const epoch = modelEditEpoch(); s.movable.Rotate = 'XYZ';
    for (const [command, args] of [['movable.move', { path: 'Cell/drag_crate', positionMm: [200, 0, 100] }], ['movable.move', { path: 'Cell/drag_crate', rotationDeg: [15, 30, 45] }], ['movable.reset', { path: 'Cell/drag_crate' }]] as const) {
      const outcome = await runCommandStep({ command, args, viewer: s.asViewer(), registry: commands, recorder, doc });
      expect(outcome.result.ok).toBe(true); expect(outcome.recorded).toBe(false);
    }
    expect(book.macros.get('Runtime')!.steps).toEqual([]); expect(doc.changeSeq).toBe(0); expect(modelEditEpoch()).toBe(epoch);
    expect(doc.whenIdle).not.toHaveBeenCalled(); expect(doc.markMetaDirty).not.toHaveBeenCalled(); recorder.stop();
  });
  it.each(['missing', 'ambiguous', 'pending'])('distinguishes a %s typed target before loading the feature', async status => {
    const s = fixture(), commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    let path = 'does-not-exist';
    if (status === 'ambiguous') { s.registry.registerNode('Other/drag_crate', new Object3D()); path = 'drag_crate'; }
    if (status === 'pending') s.viewer.placements.state = 'materializing';
    expect(await commands.execute('movable.move', { path, positionMm: [200, 0, 0] }, { viewer: s.asViewer(), origin: 'mcp' }))
      .toMatchObject({ ok: false, details: { code: `movable-path-${status}` } });
    expect(s.loads()).toBe(0); expect(s.node.position.lengthSq()).toBe(0);
  });
  it.each(['failure', 'model-change'])('does not write after feature %s during first execution', async kind => {
    const s = fixture(), commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    const ensure = vi.spyOn(s.features, 'ensure').mockImplementation(async () => {
      if (kind === 'failure') throw new Error('chunk failed');
      s.viewer.currentModelRoot = new Object3D();
    });
    expect(await commands.execute('movable.move', { path: 'Cell/drag_crate', positionMm: [200, 0, 0] }, { viewer: s.asViewer(), origin: 'mcp' }))
      .toMatchObject({ ok: false, kind: kind === 'failure' ? 'unavailable' : 'stale' });
    expect(s.node.position.lengthSq()).toBe(0); expect(ensure).toHaveBeenCalled();
  });
  it('keeps drag priority over link/other hover and clears its cached state', () => {
    const canvas = {}; setHandMoveCursor(canvas, false, true); expect(handMoveCursor(canvas, 'pointer')).toBe('grab');
    setHandMoveCursor(canvas, true, false); expect(handMoveCursor(canvas, 'move')).toBe('grabbing');
    clearHandMoveCursor(canvas); expect(handMoveCursor(canvas, 'pointer')).toBe('pointer');
    setHandMoveCursor(canvas, false, true); setHandMoveDragCursor(canvas, 'mu', true);
    setHandMoveCursor(canvas, false, true); expect(handMoveCursor(canvas, 'pointer')).toBe('grabbing');
    clearHandMoveCursor(canvas); expect(handMoveCursor(canvas, 'pointer')).toBe('grabbing');
    setHandMoveDragCursor(canvas, 'mu', false); setHandMoveDragCursor(canvas, 'gizmo', true);
    expect(handMoveCursor(canvas, 'pointer')).toBe('grabbing'); setHandMoveDragCursor(canvas, 'gizmo', false);
    expect(handMoveCursor(canvas, 'pointer')).toBe('pointer');
  });
});
