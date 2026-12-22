// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { RVDrive } from '../src/core/engine/rv-drive';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { claimAxes, releaseAxes, releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { acquireAxisOwnerSection } from '../src/core/hmi/rv-axis-owner-section-entry';
import { InspectorExtensionSections } from '../src/core/hmi/rv-inspector-section-registry';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { buildRig, SIX, RAIL, type Rig } from './helpers/external-axis-rig';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';

const offs: Array<() => void> = [];
const rigs: Rig[] = [];
afterEach(async () => {
  cleanup(); offs.splice(0).reverse().forEach(off => off());
  rigs.splice(0).reverse().forEach(h => { const robot = h.path.robot; h.path.dispose(); robot?.dispose(); });
  releaseAllAxes();
  await vi.dynamicImportSettled();
  resetExternalAxisLinks(); resetProblemsForTests();
});

function viewerFor(registry: NodeRegistry): RVViewer { return { registry } as unknown as RVViewer; }
function register(viewer: RVViewer) {
  const off = acquireAxisOwnerSection(viewer);
  offs.push(off); return off;
}
function fixture() {
  const registry = new NodeRegistry();
  const node = new Object3D(); node.name = 'Axis';
  const drive = new RVDrive(node); drive.initDrive();
  registry.registerNode('Cell/Axis', node); registry.register('Drive', 'Cell/Axis', drive);
  const viewer = viewerFor(registry); register(viewer);
  return { node, drive, viewer };
}

function pathFixture() {
  const h = buildRig(SIX(), RAIL, [{ axisPos: [90, 0, 0, 0, 0, 0], railMm: 0 }], false);
  // Component registration alone does not populate the node-to-path index.
  h.registry.registerNode('Robot/Path', h.path.node);
  rigs.push(h);
  return h;
}

describe('lazy axis owner inspector section', () => {
  it('appears, changes holder and disappears without selecting the drive again', async () => {
    const h = fixture(), a = { label: 'Station A, axis J1 (runtime)' }, b = { label: 'Station B' };
    render(<InspectorExtensionSections viewer={h.viewer} node={h.node} />);
    expect(screen.queryByText(/controlled by/)).toBeNull();
    act(() => claimAxes([h.drive], a));
    expect(await screen.findByText(`controlled by ${a.label}`)).toBeTruthy();
    act(() => { releaseAxes(a); claimAxes([h.drive], b); });
    expect(await screen.findByText(`controlled by ${b.label}`)).toBeTruthy();
    expect(screen.queryByText(`controlled by ${a.label}`)).toBeNull();
    act(() => releaseAxes(b));
    expect(screen.queryByText(/controlled by/)).toBeNull();
  });

  it('does not show an owner on another node and unregisters on host teardown', async () => {
    const h = fixture(), owner = { label: 'Station A' }, plain = new Object3D();
    claimAxes([h.drive], owner);
    const view = render(<InspectorExtensionSections viewer={h.viewer} node={plain} />);
    expect(screen.queryByText(/controlled by/)).toBeNull();
    view.rerender(<InspectorExtensionSections viewer={h.viewer} node={h.node} />);
    expect(await screen.findByText(`controlled by ${owner.label}`)).toBeTruthy();
    act(() => offs[0]());
    expect(screen.queryByText(/controlled by/)).toBeNull();
  });

  it('shares one section between inspector mounts until the last host releases it', async () => {
    const h = fixture(), secondOff = register(h.viewer), owner = { label: 'Station A' };
    claimAxes([h.drive], owner);
    render(<InspectorExtensionSections viewer={h.viewer} node={h.node} />);
    expect(await screen.findAllByText(`controlled by ${owner.label}`)).toHaveLength(1);
    act(() => offs[0]());
    expect(screen.getAllByText(`controlled by ${owner.label}`)).toHaveLength(1);
    act(() => secondOff());
    expect(screen.queryByText(/controlled by/)).toBeNull();
  });

  it.each([false, true])('shows and clears the path warning through the same lazy section (claim before start=%s)', async claimBeforeStart => {
    const h = pathFixture();
    const viewer = viewerFor(h.registry); register(viewer);
    if (!claimBeforeStart) h.path.startPath();
    render(<InspectorExtensionSections viewer={viewer} node={h.path.node} />);
    const owner = { label: 'Station A, joints (runtime)' };
    act(() => {
      claimAxes(h.joints, owner);
      if (claimBeforeStart) h.path.startPath();
    });
    const status = await screen.findByRole('status');
    expect(status.textContent).toContain(owner.label);
    expect(status.textContent).toContain('continues at MC_GroupDisable or stop');
    act(() => h.path.cancel());
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('updates the path warning when one of several claim holders releases its axes', async () => {
    const h = pathFixture();
    const viewer = viewerFor(h.registry); register(viewer);
    h.path.startPath();
    render(<InspectorExtensionSections viewer={viewer} node={h.path.node} />);
    const a = { label: 'Station A' }, b = { label: 'Station B' };
    act(() => { claimAxes([h.joints[0]], a); claimAxes([h.joints[1]], b); });
    const status = await screen.findByRole('status');
    expect(status.textContent).toContain(a.label); expect(status.textContent).toContain(b.label);
    act(() => releaseAxes(a));
    await waitFor(() => {
      const current = screen.getByRole('status');
      expect(current.textContent).not.toContain(a.label);
      expect(current.textContent).toContain(b.label);
    });
    expect(h.path.getLiveState().OwnershipPaused).toBe(true);
    act(() => releaseAxes(b));
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  });

  it('leaves no path warning after a claim and immediate resume', async () => {
    const h = pathFixture();
    const viewer = viewerFor(h.registry); register(viewer);
    h.path.startPath();
    render(<InspectorExtensionSections viewer={viewer} node={h.path.node} />);
    const owner = { label: 'Transient station' };
    await act(async () => {
      claimAxes(h.joints, owner); releaseAxes(owner);
      await vi.dynamicImportSettled();
    });
    expect(h.path.pausedBy).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
