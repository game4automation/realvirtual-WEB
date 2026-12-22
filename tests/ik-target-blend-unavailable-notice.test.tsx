// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Group } from 'three';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { RVDrive } from '../src/core/engine/rv-drive';
import { pathBlendSlot } from '../src/core/engine/rv-ik-path';
import { registerComponentSchema, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import type { RVViewer } from '../src/core/rv-viewer';

beforeEach(async () => {
  localStorage.clear();
  pathBlendSlot.createRun = null;
  registerComponentSchema('IKTarget', loadSchemaFromSpec('IKTarget'));
  registerComponentSchema('Drive', loadSchemaFromSpec('Drive'));
  await ensureUiMeta();
  // Populate the section's lazy-module cache before rendering, including absence checks.
  await loadFieldGroups();
});

afterEach(() => {
  cleanup();
  pathBlendSlot.createRun = null;
  vi.restoreAllMocks();
});

function fixture(enableBlending = true) {
  const registry = new NodeRegistry();
  const root = new Group(); root.name = 'Cell';
  const targetNode = new Group(); targetNode.name = 'Target'; root.add(targetNode);
  const driveNode = new Group(); driveNode.name = 'Drive'; root.add(driveNode);
  const target = new RVIKTarget(targetNode), drive = new RVDrive(driveNode);
  target.EnableBlending = enableBlending;
  const targetPath = 'Cell/Target', drivePath = 'Cell/Drive';
  const targetData = { EnableBlending: enableBlending, BlendRadius: target.BlendRadius };
  const driveData = { UseLimits: drive.UseLimits };
  targetNode.userData.realvirtual = { IKTarget: targetData };
  driveNode.userData.realvirtual = { Drive: driveData };
  registry.registerNode('Cell', root);
  registry.registerNode(targetPath, targetNode); registry.registerNode(drivePath, driveNode);
  registry.register('IKTarget', targetPath, target); registry.register('Drive', drivePath, drive);
  const viewer = { registry, currentModelRoot: root, selectionManager: { select: vi.fn() }, simTime: 0,
    on: () => () => {}, getPlugin: () => undefined } as unknown as RVViewer;
  return { viewer, targetPath, drivePath, targetData, driveData };
}

function section(f: ReturnType<typeof fixture>, componentType: 'IKTarget' | 'Drive' = 'IKTarget') {
  return render(<ComponentSection
    nodePath={componentType === 'IKTarget' ? f.targetPath : f.drivePath}
    componentType={componentType}
    data={componentType === 'IKTarget' ? f.targetData : f.driveData}
    overriddenFields={new Set<string>()} consumedOnly={true}
    onFieldEdit={vi.fn()} onFieldReset={vi.fn()} onResetComponent={vi.fn()}
    viewer={f.viewer} signalStore={null}
  />);
}

function expectNoNotice() {
  // plan-2645 D15: reference notes may coexist; only the blend notice must be absent.
  expect(screen.queryByText(/blending is not available in this build/i, { selector: '[role="note"]' })).toBeNull();
  expect(screen.queryByText(/blending is not available in this build/i)).toBeNull();
  expect(screen.queryByText(/halts at every target/i)).toBeNull();
}

describe('IKTarget blend unavailable notice (plan-2389 2.4)', () => {
  it('shows an accessible note explaining the halt fallback when blending has no provider', async () => {
    section(fixture());
    // plan-2645 D15: select the blend notice rather than every note in the section.
    const note = await screen.findByText(/blending is not available in this build/i, { selector: '[role="note"]' });
    expect(note.textContent).toMatch(/blending is not available in this build/i);
    expect(note.textContent).toMatch(/halts at every target/i);
  });

  it('shows no notice when a blend provider is registered', () => {
    pathBlendSlot.createRun = vi.fn(() => ({
      active: false, tryStart: () => false, step: vi.fn(), abort: vi.fn(), dispose: vi.fn(),
    }));
    section(fixture());
    expectNoNotice();
  });

  it('shows no notice when EnableBlending is false', () => {
    section(fixture(false));
    expectNoNotice();
  });

  it('shows no notice for a Drive section even with a blending target in the registry', () => {
    section(fixture(), 'Drive');
    expectNoNotice();
  });
});
