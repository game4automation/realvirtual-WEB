// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three';
import { RVEmbedViewer } from '../src/embed/rv-embed-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { muNode, PART } from './_mu-preplaced-fixture';
it('activates a preplaced MU and carries it along the belt', async () => {
  const root = new Group(); root.name = 'Line';
  const belt = new Group(); belt.name = 'Belt';
  // A surface gets its speed from a Drive; it has no authored Speed field.
  belt.userData.realvirtual = {
    Drive: { Direction: 'LinearX', TargetSpeed: 100, JogForward: true },
    TransportSurface: {},
  };
  belt.add(new Mesh(new BoxGeometry(4, 0.2, 1), new MeshStandardMaterial()));
  root.add(belt, muNode('Part', PART, [0, 0.1, 0]));
  const viewer = new RVEmbedViewer();
  try {
    const result = await viewer.loadModel('preplaced.glb', await objectToGlb(root));
    const mu = result.transportManager.preplacedMUs.find(m => m.node.name === 'Part')!;
    expect(mu).toBeDefined(); expect(mu.preplaced).toBe(true);
    expect(result.transportManager.mus).toContain(mu);
    const surface = result.transportManager.surfaces[0];
    expect(surface.drive).toBe(result.drives[0]);
    const position = mu.node.position.clone();
    viewer.setPaused('document-hidden', false);
    for (let i = 0; i < 120; i++) viewer.step(1 / 60, { render: false });
    expect(Math.abs(surface.speed)).toBeGreaterThan(0);
    expect(mu.node.position.distanceTo(position)).toBeGreaterThan(0.01);
  } finally { viewer.dispose(); }
});
