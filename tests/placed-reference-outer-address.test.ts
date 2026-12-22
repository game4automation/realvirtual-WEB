// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2484 Phase 1 (LOP #401) — a reference field of a component INSIDE placed
 * content, edited through the shared field write (the setField op the Inspector
 * and `editor.setField` / `web_editor_set_field` both end in), must be stored as
 * an address read from the STORING document (contract-node-identity rule 9,
 * clarification 2026-11-15): the override lives in `AssetOverrides.byAddress`
 * of the OUTERMOST placement, so its reference value names its target from the
 * outer document (`#id`, `p#id`, `p/b#id`) — never relative to the placed file.
 *
 * Cases: (a) the stored override value is the outer address; (b) save → reload
 * resolves the same outer target (resolved path + live signal value); (c) undo
 * then redo keeps the same stored value. `routed` covers a two-level placement
 * (outer → assembly → robot) where the edited axis sits in the inner file.
 *
 * Targets in OTHER documents of the storing document (found in the real viewer,
 * DemoPlanner: a TransportSurface Drive reference picked in a sibling placement was
 * stored as the raw registry path with its `//` placement segment): (s-a) a target in
 * a SIBLING placement is stored as `p#id`, (s-b) a target two levels down (a placement
 * inside a sibling placement) as `p/b#id`, (s-c) a target inside the owner's OWN
 * placement as `robot-a#id` — all relative to the storing (outer) document and all
 * resolving after save -> reload; (s-d) a path that names no node exactly is never
 * stored silently as a path in the override (rules 1, 4): the edit is refused and the
 * refusal is visible in Problems.
 *
 * Synthetic fixtures only (addressed robot + a cell with two signals).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Group, Object3D } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { getAssetOverrides } from '../src/core/engine/rv-asset-reference';
import { setNodeId } from '../src/core/engine/rv-node-id';
import type { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { createSignalWriter } from '../src/core/engine/rv-signal-store';
import { getProblems } from '../src/core/hmi/problems-store';
import { authoredAssetRelativePath, listReferenceCandidates } from '../src/core/hmi/rv-reference-field';
import { addressedRobotTree } from './helpers/addressed-robot-fixture';
import { dataUrlOf, jsonNodes, referenceNode } from './helpers/nested-placement-fixture';
import { openEditorDocumentBytes, type EditorDocumentHarness } from './helpers/editor-document-harness';

const AXIS = 'nid-addressed-axis-1';
const OUTER_TARGET = 'cell-a';
const outerRef = { type: 'ComponentReference', address: `#${OUTER_TARGET}`, componentType: 'PLCOutputFloat' };

let editor: EditorDocumentHarness | null = null;
afterEach(() => { editor?.dispose(); editor = null; });

function signal(name: string, id: string): Object3D {
  const node = new Object3D(); node.name = name; setNodeId(node, id);
  node.userData.realvirtual.PLCOutputFloat = { Name: name, Status: { Value: 0 } };
  return node;
}

/** A cell (outer document) with two signals and one robot placement `robot-a`; `routed` puts an assembly between. */
async function cellBytes(routed: boolean): Promise<ArrayBuffer> {
  const robot = addressedRobotTree();
  robot.remove(robot.getObjectByName('ExistingPath')!);
  robot.getObjectByName('A1')!.userData.realvirtual.Drive_FollowPosition = { Scale: 1, Offset: 0 };
  let url = dataUrlOf(await exportAssetGlb(robot, robot.name));
  if (routed) {
    const assembly = new Group(); assembly.name = 'Assembly';
    // An own signal of the assembly (inner document) — a target the edit must NOT land on.
    assembly.add(signal('InnerJ1', 'inner-signal'));
    assembly.add(referenceNode('NestedRobot', 'nested', url, true, [0, 0, 0], 'synthetic-robot'));
    url = dataUrlOf(await objectToGlb(assembly));
  }
  const cell = new Group(); cell.name = 'Cell';
  cell.add(signal('CellJ1A', OUTER_TARGET), signal('CellJ1B', 'cell-b'));
  cell.add(referenceNode('Robot_a', 'robot-a', url, true, [0, 0, 0], routed ? 'synthetic-assembly' : 'synthetic-robot'));
  return objectToGlb(cell);
}

function storedOverride(h: EditorDocumentHarness, routed: boolean): unknown {
  const owner = h.viewer.registry!.getNodeByAddress('robot-a')!;
  return getAssetOverrides(owner)?.byAddress[`${routed ? 'nested' : ''}#${AXIS}`]?.Drive_FollowPosition?.Position;
}

function axisOf(h: EditorDocumentHarness, routed: boolean): Object3D {
  const axis = h.viewer.registry!.getNodeByAddress(AXIS, `robot-a${routed ? '/nested' : ''}`);
  expect(axis, 'the edited axis inside the placement is addressable').not.toBeNull();
  return axis!;
}

function resolvedPosition(h: EditorDocumentHarness, axis: Object3D): unknown {
  return h.viewer.registry!.componentOn<RVDriveFollowPosition>(axis, 'Drive_FollowPosition')!.Position;
}

function outerTargetPath(h: EditorDocumentHarness): string {
  const target = h.viewer.registry!.getNodeByAddress(OUTER_TARGET);
  expect(target, 'the outer signal is addressable').not.toBeNull();
  const path = h.viewer.registry!.getPathForNode(target!);
  expect(path).toBeTypeOf('string');
  return path!;
}

/** The same op the Inspector's reference picker issues: a path-spelled ComponentReference into the shared field write. */
async function setOuterReference(h: EditorDocumentHarness, routed: boolean): Promise<void> {
  const axis = axisOf(h, routed);
  const previous = axis.userData.realvirtual.Drive_FollowPosition.Position;
  await h.doc.setFieldAwaited(h.pathOf(axis), 'Drive_FollowPosition', 'Position', {
    type: 'ComponentReference', componentType: 'PLCOutputFloat', path: outerTargetPath(h),
  }, previous);
  await h.doc.whenIdle();
}

describe('plan-2484 — a reference field set inside placed content is stored as an outer-document address', () => {
  it.each([false, true])('(a) the byAddress override value is the outer address (routed=%s)', async (routed) => {
    editor = await openEditorDocumentBytes('cell.glb', await cellBytes(routed), { mode: 'deferred' });
    await setOuterReference(editor, routed);
    expect(storedOverride(editor, routed)).toEqual(outerRef);
    // The saved file carries the same value on the outermost reference node.
    const nodes = jsonNodes(await exportAssetGlb(editor.viewer.currentModelRoot!, 'cell')) as
      Array<{ extras?: { realvirtual?: Record<string, unknown> } }>;
    const placement = nodes.find(n => n.extras?.realvirtual?.NodeId === 'robot-a');
    const saved = placement?.extras?.realvirtual?.AssetOverrides as
      { byAddress?: Record<string, { Drive_FollowPosition?: { Position?: unknown } }> } | undefined;
    expect(saved?.byAddress?.[`${routed ? 'nested' : ''}#${AXIS}`]?.Drive_FollowPosition?.Position).toEqual(outerRef);
  });

  it.each([false, true])('(b) save -> reload resolves the same outer target (routed=%s)', async (routed) => {
    editor = await openEditorDocumentBytes('cell.glb', await cellBytes(routed), { mode: 'deferred' });
    await setOuterReference(editor, routed);
    expect(resolvedPosition(editor, axisOf(editor, routed)), 'the live edit resolves the outer signal').toBe(outerTargetPath(editor));
    const saved = await exportAssetGlb(editor.viewer.currentModelRoot!, 'cell');
    editor.dispose(); editor = null;

    editor = await openEditorDocumentBytes('cell.glb', saved, { mode: 'deferred' });
    // Registry paths are not stable across loads; the target is compared by identity.
    const resolved = resolvedPosition(editor, axisOf(editor, routed));
    const path = outerTargetPath(editor);
    expect(resolved, `the reloaded reference resolves to the outer signal ${OUTER_TARGET}`).toBe(path);
    createSignalWriter(editor.viewer.signalStore!, 'interface:plan-2484', 'interface').set('CellJ1A', 37);
    expect(editor.viewer.signalStore!.getFloatByPath(path)).toBe(37);
  });

  it.each([false, true])('(c) undo then redo keeps the same stored value (routed=%s)', async (routed) => {
    editor = await openEditorDocumentBytes('cell.glb', await cellBytes(routed), { mode: 'deferred' });
    await setOuterReference(editor, routed);
    const stored = storedOverride(editor, routed);
    expect(stored).toBeDefined();
    await editor.doc.undo();
    expect(storedOverride(editor, routed)).toBeUndefined();
    await editor.doc.redo();
    expect(storedOverride(editor, routed)).toEqual(stored);
    expect(storedOverride(editor, routed)).toEqual(outerRef);
  });
});

// ─── Targets in other documents of the storing document ────────────────────

const BOX_SIG = 'box-sig';
const ROBOT_SIG = 'robot-sig';

/** An asset that is nothing but one signal (`BoxSig`, id `box-sig`). */
async function boxUrl(): Promise<string> {
  const box = new Group(); box.name = 'Box';
  // Two children: a single-child root would be collapsed into the placement on load.
  box.add(signal('BoxSig', BOX_SIG), signal('BoxSpare', 'box-spare'));
  return dataUrlOf(await objectToGlb(box));
}

/**
 * A cell placing the robot (`robot-a`, with an own signal `RobotSig`), a sibling box
 * (`box-1`) and a sibling assembly (`asm-1`) that places the box again (`inner-box`).
 */
async function siblingCellBytes(rootName = 'Cell'): Promise<ArrayBuffer> {
  const robot = addressedRobotTree();
  robot.remove(robot.getObjectByName('ExistingPath')!);
  robot.getObjectByName('A1')!.userData.realvirtual.Drive_FollowPosition = { Scale: 1, Offset: 0 };
  robot.add(signal('RobotSig', ROBOT_SIG));
  const robotUrl = dataUrlOf(await exportAssetGlb(robot, robot.name));
  const box = await boxUrl();
  const asm = new Group(); asm.name = 'Asm';
  asm.add(signal('AsmSpare', 'asm-spare'));
  asm.add(referenceNode('InnerBox', 'inner-box', box, true, [0, 0, 0], 'synthetic-box'));
  const asmUrl = dataUrlOf(await objectToGlb(asm));
  const cell = new Group(); cell.name = rootName;
  cell.add(signal('CellJ1A', OUTER_TARGET));
  cell.add(referenceNode('Robot_a', 'robot-a', robotUrl, true, [0, 0, 0], 'synthetic-robot'));
  cell.add(referenceNode('Box_1', 'box-1', box, true, [1, 0, 0], 'synthetic-box'));
  cell.add(referenceNode('Asm_1', 'asm-1', asmUrl, true, [2, 0, 0], 'synthetic-asm'));
  return objectToGlb(cell);
}

/** The Inspector picker's op: a path-spelled ComponentReference into the shared field write. */
async function setReferenceByPath(h: EditorDocumentHarness, path: string): Promise<void> {
  const axis = axisOf(h, false);
  const previous = axis.userData.realvirtual.Drive_FollowPosition.Position;
  await h.doc.setFieldAwaited(h.pathOf(axis), 'Drive_FollowPosition', 'Position', {
    type: 'ComponentReference', componentType: 'PLCOutputFloat', path,
  }, previous);
  await h.doc.whenIdle();
}

function pathOfAddress(h: EditorDocumentHarness, id: string, occurrence: string): string {
  const node = h.viewer.registry!.getNodeByAddress(id, occurrence);
  expect(node, `${occurrence}#${id} is addressable`).not.toBeNull();
  return h.viewer.registry!.getPathForNode(node!)!;
}

/**
 * The path the Inspector's reference picker writes for the target: its candidate path
 * (`listReferenceCandidates` -> `authoredAssetRelativePath` below `currentModelRoot`),
 * else (`registry`) the registry path an MCP caller passes.
 */
function spelledPath(h: EditorDocumentHarness, id: string, occurrence: string, spelling: 'picker' | 'registry'): string {
  const registryPath = pathOfAddress(h, id, occurrence);
  if (spelling === 'registry') return registryPath;
  const node = h.viewer.registry!.getNodeByAddress(id, occurrence)!;
  const path = authoredAssetRelativePath(node, h.viewer.currentModelRoot);
  expect(path, 'the picker can spell the target').toBeTypeOf('string');
  const candidates = listReferenceCandidates((cb) => h.viewer.registry!.forEachNode(cb),
    { kind: 'signal', signalTypes: ['PLCOutputFloat'] }, h.viewer.currentModelRoot);
  expect(candidates.map(c => c.path), 'the picker offers exactly this spelling').toContain(path);
  return path!;
}

describe('plan-2484 — a reference into another document of the storing document is an outer address', () => {
  // `AuxScene`: the document root takes the viewer root's name, so the loader renames
  // it (`AuxScene_1`) and the authored spelling of a path differs from the live one;
  // `''`: an unnamed document root (a `//` segment in every path) — the DemoPlanner
  // shapes in which the pick was stored as a raw path.
  const cases: Array<[string, string, string, string]> = [
    ['(s-a) a sibling placement', 'box-1', BOX_SIG, 'Cell'],
    ['(s-b) a placement inside a sibling placement', 'asm-1/inner-box', BOX_SIG, 'Cell'],
    ['(s-c) the owner\'s own placement', 'robot-a', ROBOT_SIG, 'Cell'],
    ['(s-a) a sibling placement, renamed document root', 'box-1', BOX_SIG, 'AuxScene'],
    ['(s-b) a placement inside a sibling placement, renamed document root', 'asm-1/inner-box', BOX_SIG, 'AuxScene'],
    ['(s-c) the owner\'s own placement, renamed document root', 'robot-a', ROBOT_SIG, 'AuxScene'],
    ['(s-a) a sibling placement, unnamed document root', 'box-1', BOX_SIG, ''],
    ['(s-b) a placement inside a sibling placement, unnamed document root', 'asm-1/inner-box', BOX_SIG, ''],
    ['(s-c) the owner\'s own placement, unnamed document root', 'robot-a', ROBOT_SIG, ''],
  ];
  it.each(cases.flatMap(([label, occ, id, root]) => (['picker', 'registry'] as const)
    .map(spelling => [`${label}, ${spelling} spelling`, occ, id, root, spelling] as const)))
  ('%s: stored as the address relative to the storing document, resolves after save -> reload', async (_label, occ, id, rootName, spelling) => {
    editor = await openEditorDocumentBytes('cell.glb', await siblingCellBytes(rootName), { mode: 'deferred' });
    const targetPath = spelledPath(editor, id, occ, spelling);
    await setReferenceByPath(editor, targetPath);
    const expected = { type: 'ComponentReference', address: `${occ}#${id}`, componentType: 'PLCOutputFloat' };
    expect(storedOverride(editor, false), `picked ${targetPath}`).toEqual(expected);
    expect(resolvedPosition(editor, axisOf(editor, false))).toBe(pathOfAddress(editor, id, occ));
    const saved = await exportAssetGlb(editor.viewer.currentModelRoot!, 'cell');
    editor.dispose(); editor = null;
    editor = await openEditorDocumentBytes('cell.glb', saved, { mode: 'deferred' });
    expect(storedOverride(editor, false)).toEqual(expected);
    expect(resolvedPosition(editor, axisOf(editor, false))).toBe(pathOfAddress(editor, id, occ));
  });

  it('(s-d) a path that names no node exactly is refused and reported, never stored as a path', async () => {
    editor = await openEditorDocumentBytes('cell.glb', await siblingCellBytes(), { mode: 'deferred' });
    const before = storedOverride(editor, false);
    let refused: unknown = null;
    try { await setReferenceByPath(editor, 'Cell/NoSuchSignal'); } catch (e) { refused = e; }
    const stored = storedOverride(editor, false) as Record<string, unknown> | undefined;
    expect(stored?.path, 'no raw path in the override').toBeUndefined();
    expect(stored).toEqual(before);
    const problem = getProblems().find(p => p.code === 'reference-not-rehomed');
    expect(problem ?? refused, 'the refusal is visible (Problems entry or op error)').toBeTruthy();
  });
});
