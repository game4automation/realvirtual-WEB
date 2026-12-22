// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2592 Phase 1 — the REAL Inspector and Set-Position callers.
 *
 * The Inspector's Transform section and the Set-Position dialog write a
 * placement transform by moving the node and emitting `layout-transform-update`;
 * the planner's listener commits it through `buildPlacementTransformOp`. These
 * tests click the real buttons and check that the bound program moves with the
 * placement in ONE undo step.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { LayoutTransformSection } from '../src/core/hmi/rv-property-inspector';
import { SetPositionDialog, openSetPositionDialog, closeSetPositionDialog } from '../src/core/hmi/SetPositionDialog';
import type { RVViewer } from '../src/core/rv-viewer';
import { bootProgramRig, expectMatrix, moved, world, type ProgramRig } from './helpers/planner-program-rig';

const h = vi.hoisted(() => ({ store: null as unknown }));
vi.mock('../src/core/hmi/scene/scene-store-singleton', () => ({ getSceneStore: () => h.store }));

const boot = (): Promise<ProgramRig> => bootProgramRig(s => { h.store = s; });

describe('plan-2592 Phase 1 - real Inspector / Set-Position callers carry the programs', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { localStorage.removeItem('rv-layout-autosave'); warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { cleanup(); closeSetPositionDialog(); warn.mockRestore(); h.store = null; localStorage.removeItem('rv-layout-autosave'); });

  async function movedAway(rig: ProgramRig): Promise<void> {
    const r = await rig.run('layout.move', { id: rig.id, x: 2, y: 0.3, z: 1, ry: 40 }); await rig.settle();
    expect(r.ok, JSON.stringify(r)).toBe(true);
  }

  it('Inspector Transform "Reset position" and "Reset rotation": the program follows, ONE undo step each', async () => {
    const rig = await boot();
    rig.liveEvents();
    await movedAway(rig);
    const viewer = rig.harness.viewer as unknown as RVViewer;
    const path = rig.registry.getPathForNode(rig.root)!;
    render(<RVViewerProvider value={viewer}><LayoutTransformSection viewer={viewer} nodePath={path} locked={false} /></RVViewerProvider>);
    let ops0 = rig.doc.opCount;
    let r = await moved(rig, [rig.program], async () => { await act(async () => { fireEvent.click(screen.getByLabelText('Reset position to 0,0,0')); }); });
    expect(rig.doc.opCount).toBe(ops0 + 1);
    expect(rig.root.position.length()).toBeLessThan(1e-9);
    expectMatrix(world(rig.program), r.D.clone().multiply(r.before.get(rig.program)!));
    // Two Inspector edits of the same placement within the coalesce window are ONE step (a scrub);
    // the second click comes after the window, so it is its own step.
    await new Promise(res => setTimeout(res, 700));
    ops0 = rig.doc.opCount;
    r = await moved(rig, [rig.program], async () => { await act(async () => { fireEvent.click(screen.getByLabelText('Reset rotation to 0,0,0')); }); });
    expect(rig.doc.opCount).toBe(ops0 + 1);
    expectMatrix(world(rig.program), r.D.clone().multiply(r.before.get(rig.program)!));
    const afterBoth = world(rig.program);
    await rig.doc.undo(); await rig.settle();
    expect(rig.root.rotation.y).toBeCloseTo(40 * Math.PI / 180, 6);
    await rig.doc.redo(); await rig.settle();
    expectMatrix(world(rig.program), afterBoth);
  });

  it('Set-Position dialog "Reset position": the program follows, ONE undo step', async () => {
    const rig = await boot();
    rig.liveEvents();
    await movedAway(rig);
    const viewer = rig.harness.viewer as unknown as RVViewer;
    const path = rig.registry.getPathForNode(rig.root)!;
    rig.harness.viewer.selectionManager.select(path);
    render(<RVViewerProvider value={viewer}><SetPositionDialog /></RVViewerProvider>);
    await act(async () => { openSetPositionDialog(viewer, [path]); });
    const ops0 = rig.doc.opCount;
    const { before, D } = await moved(rig, [rig.program, rig.loose],
      async () => { await act(async () => { fireEvent.click(screen.getByLabelText('Reset position to 0')); }); });
    expect(rig.doc.opCount).toBe(ops0 + 1);
    expect(rig.root.position.length()).toBeLessThan(1e-9);
    expectMatrix(world(rig.program), D.clone().multiply(before.get(rig.program)!));
    expectMatrix(world(rig.loose), D.clone().multiply(before.get(rig.loose)!));
    await rig.doc.undo(); await rig.settle();
    expectMatrix(world(rig.program), before.get(rig.program)!);
  });
});
