// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { RVEmbedViewer } from '../src/embed/rv-embed-viewer';
import type { PlacementHost } from '../src/core/engine/rv-placement-integrate';
import { activatePlacementTransparency, transparencyPlacementBytes, watchTransparencyPlacement } from './helpers/transparency-placement-fixture';

it('embed removal releases a placement below a surviving TRUE outer owner before its materials', async () => {
  const viewer = new RVEmbedViewer({ width: 320, height: 200 });
  let off = () => {};
  try {
    const loaded = await viewer.loadModel('embed-transparency.glb', await transparencyPlacementBytes());
    const host = (viewer as unknown as { placementHost(): PlacementHost }).placementHost();
    const deps = host.initContext!()!;
    expect(deps.events).toBeUndefined();
    const component = activatePlacementTransparency(loaded.root, deps);
    const manager = deps.transparency!.manager!;
    const placements = viewer.placementInstancer;
    const placement = loaded.root.getObjectByName('Placement')!;
    const instance = placements.instanceOf(placement)!;
    const watched = watchTransparencyPlacement(placements.bakeRegistry, instance, component);
    off = watched.off;
    const entry = placements.placementEntries().find((entry) => entry.node === placement)!;
    expect(entry).toBeTruthy();
    placements.setEnabledAssignments(new Map([[entry.occurrence, false]]));
    await placements.disablePlacement(entry);
    watched.expectReleased();
    expect(loaded.root.parent).toBe(viewer.scene);
    expect(manager.size).toBe(1);
    viewer.step(0, { render: false }); manager.update();
    component.dispose(); manager.clear();
    watched.expectReleased();
  } finally { off(); viewer.dispose(); }
});
