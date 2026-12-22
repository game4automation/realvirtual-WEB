// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 D7 — the type lock at the document backstop. Every component write (generic field edit,
 * reset, add/remove, root field, composite) on a type outside `editableComponentTypes` is refused
 * before anything applies: no executor call, no history entry. A command the profile declares as a
 * domain write (`layout.socketReplace`, `ik.target.*`) may write other types while it runs.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { RvDocument } from '../src/core/ops/rv-document';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import {
  applyAppProfile, componentWriteRefusal, opComponentWriteRefusal, withCommandWrites, _resetAppProfileForTest,
} from '../src/core/rv-app-profile';

const identity = { projectId: 'p', documentId: 'd' };
const REASON = 'Not part of Robot Planner. Available in realvirtual.';
let n = 0;
const op = (fields: Record<string, unknown>): RvOp =>
  ({ id: `op-${++n}`, ts: Date.now(), schemaV: 1, ...fields }) as unknown as RvOp;
const setField = (componentType: string, fieldName = 'Speed') =>
  op({ kind: 'setField', nodePath: 'Cell/Robot', componentType, fieldName, value: 1, prev: 0 });

function rig() {
  const applyForward = vi.fn(async () => {});
  const doc = new RvDocument({ id: 'doc', name: 'Cell', mode: 'scene', executor: { applyForward, applyInverse: async () => {} } });
  return { doc, applyForward };
}

function robotPlanner(): void {
  applyAppProfile('app', {
    commands: { allow: ['layout.socketReplace', 'ik.target.insert'], reason: REASON },
    editableComponentTypes: ['IKPath', 'IKTarget'],
    domainWrites: ['layout.socketReplace', 'ik.target.*'],
  }, identity);
}

afterEach(() => _resetAppProfileForTest());

describe('generic writes on other component types', () => {
  it('refuses setField, unsetField, addComponent, removeComponent and root fields without a data change or history entry', async () => {
    const { doc, applyForward } = rig();
    robotPlanner();
    const refused: RvOp[] = [
      setField('Drive'),
      op({ kind: 'unsetField', nodePath: 'Cell/Robot', componentType: 'Drive', fieldName: 'Speed', prev: 1 }),
      op({ kind: 'addComponent', nodePath: 'Cell/Robot', componentType: 'Sensor', fields: {} }),
      op({ kind: 'removeComponent', nodePath: 'Cell/Robot', componentType: 'Drive', fields: {} }),
      op({ kind: 'setRootComponentField', component: 'DESManager', field: 'x', value: 1, prev: 0 }),
      op({ kind: 'composite', label: 'many', ops: [setField('IKTarget'), setField('Drive')] }),
    ];
    for (const item of refused) {
      await expect(doc.applyOp(item)).rejects.toThrow(REASON);
    }
    expect(applyForward).not.toHaveBeenCalled();
    expect(doc.opCount).toBe(0);
    expect(doc.dirty).toBe(false);
  });

  it('keeps IKPath and IKTarget writable and does not look at structure ops', async () => {
    const { doc, applyForward } = rig();
    robotPlanner();
    await doc.applyOp(setField('IKTarget', 'Position'));
    await doc.applyOp(setField('IKPath', 'Speed'));
    await doc.applyOp(op({ kind: 'renameNode', nodePath: 'Cell/Robot', name: 'A', prevName: 'B' }));
    expect(applyForward).toHaveBeenCalledTimes(3);
    expect(doc.opCount).toBe(3);
  });

  it('refuses the same write on the planned-op path', async () => {
    const { doc, applyForward } = rig();
    robotPlanner();
    await expect(doc.applyPlanned(() => ({ op: setField('Drive'), result: 1 }))).rejects.toThrow(REASON);
    expect(applyForward).not.toHaveBeenCalled();
    expect(doc.opCount).toBe(0);
  });
});

describe('domain writes by the executing command', () => {
  it('lets layout.socketReplace write the socket reference types, and only while it runs', async () => {
    const { doc, applyForward } = rig();
    robotPlanner();
    const reference = setField('AssetReference', 'catalogId');
    await withCommandWrites('layout.socketReplace', () => doc.applyOp(reference));
    expect(applyForward).toHaveBeenCalledTimes(1);
    await expect(doc.applyOp(setField('AssetReference', 'catalogId'))).rejects.toThrow(REASON);
    expect(applyForward).toHaveBeenCalledTimes(1);
  });

  it('matches a family pattern and refuses a command outside the list', async () => {
    const { doc } = rig();
    robotPlanner();
    await withCommandWrites('ik.target.insert', () => doc.applyOp(setField('Anything')));
    await expect(withCommandWrites('editor.setField', () => doc.applyOp(setField('Anything')))).rejects.toThrow(REASON);
  });

  it('forgets the command id when the run ends, also after a throw', async () => {
    robotPlanner();
    await expect(withCommandWrites('layout.socketReplace', () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(opComponentWriteRefusal(setField('Drive'))).toBe(REASON);
  });
});

describe('queries and the standard product', () => {
  it('answers per type and command id', () => {
    robotPlanner();
    expect(componentWriteRefusal('IKPath')).toBeNull();
    expect(componentWriteRefusal('Drive')).toBe(REASON);
    expect(componentWriteRefusal('Drive', 'layout.socketReplace')).toBeNull();
    expect(componentWriteRefusal('RobotIK')).toBe(REASON);
  });

  it('writes anything without a profile, and a profile without editableComponentTypes locks no type', async () => {
    const { doc, applyForward } = rig();
    await doc.applyOp(setField('Drive'));
    applyAppProfile('only-ui', { hiddenUi: ['x'] }, identity);
    await doc.applyOp(setField('Drive', 'Other'));
    expect(applyForward).toHaveBeenCalledTimes(2);
  });

  it('intersects owners: a type must be editable for each', () => {
    applyAppProfile('a', { editableComponentTypes: ['IKPath', 'Drive'] }, identity);
    applyAppProfile('b', { editableComponentTypes: ['IKPath'] }, identity);
    expect(componentWriteRefusal('IKPath')).toBeNull();
    expect(componentWriteRefusal('Drive')).not.toBeNull();
  });
});

describe('known residual risk of the command stack (plan-2852 P1, decided by the orchestrator 2026-12-19)', () => {
  // `withCommandWrites` is an ambient stack, not a per-op context: the executing command's id is not
  // carried in the op or in `RvApplyOptions`. While a domainWrites command is suspended on an await,
  // an UNRELATED generic write that reaches the backstop in the meantime is judged with the id of that
  // command and passes. Not fixed in P1 (it would touch every apply caller); this test documents the
  // behaviour so a change of it is a decision, not an accident. When the id moves into the op context
  // the first assertion flips to a refusal and this block is replaced by the strict variant.
  it('lets a concurrent generic write on another type pass while a domainWrites command is suspended', async () => {
    const { doc, applyForward } = rig();
    robotPlanner();
    let release!: () => void;
    const suspended = withCommandWrites('layout.socketReplace', () => new Promise<void>((resolve) => { release = resolve; }));
    // The concurrent write: a generic Drive edit, outside every command of the profile.
    await doc.applyOp(setField('Drive'));
    expect(applyForward).toHaveBeenCalledTimes(1);
    release();
    await suspended;
    // Once the command ended the same write is refused again.
    await expect(doc.applyOp(setField('Drive'))).rejects.toThrow(REASON);
    expect(applyForward).toHaveBeenCalledTimes(1);
  });

  it('keeps the window as short as the command: the id is forgotten at the end, also with two commands overlapping', async () => {
    robotPlanner();
    let releaseFirst!: () => void;
    const first = withCommandWrites('layout.socketReplace', () => new Promise<void>((resolve) => { releaseFirst = resolve; }));
    await withCommandWrites('ik.target.insert', () => {});
    // The earlier command is still the innermost running one: its permission stays in force.
    expect(opComponentWriteRefusal(setField('Drive'))).toBeNull();
    releaseFirst();
    await first;
    expect(opComponentWriteRefusal(setField('Drive'))).toBe(REASON);
  });
});

describe('the point gizmo commit (plan-2852 D20)', () => {
  // The gesture of the path-point gizmo commits directly (commands-mcp 2) and writes the point's component. An
  // application that locks generic component writes lists `ik.target.set` in `domainWrites`; the gesture only passes
  // the backstop if its commit runs as that command. Guard: the wrap stays where the persistence starts.
  it('runs the persistence of a moved point as ik.target.set, so a profile can allow exactly it', async () => {
    const source = (await import('../src/plugins/ik-target-edit-plugin.ts?raw')).default;
    expect(source).toContain("withCommandWrites('ik.target.set', () => this.persistPose(");
  });

  it('lets a pose write on IKTarget through under that command and refuses the same write outside it', async () => {
    const { doc } = rig();
    applyAppProfile('app', {
      commands: { allow: ['ik.target.set'], reason: REASON }, editableComponentTypes: [], domainWrites: ['ik.target.set'],
    }, identity);
    await withCommandWrites('ik.target.set', () => doc.applyOp(setField('IKTarget', 'Position')));
    await expect(doc.applyOp(setField('IKTarget', 'Position'))).rejects.toThrow(REASON);
  });
});
