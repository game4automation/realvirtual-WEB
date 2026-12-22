// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { Group } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { RVEmbedViewer } from '../src/embed/rv-embed-viewer';
import { registerEmbedComponentFeature, registerEmbedExtension } from '../src/embed/rv-embed-extensions';
import { plainBytes } from './helpers/nested-placement-fixture';
it('cold component import reaches two existing viewers exactly once each', async () => {
  const a = new RVEmbedViewer(), b = new RVEmbedViewer();
  const loaded = vi.fn(), factory = vi.fn(() => ({ onModelLoaded: loaded }));
  let unregister = () => {};
  const load = vi.fn(async () => { unregister = registerEmbedExtension(factory); });
  registerEmbedComponentFeature('EmbedFeatureFixture', load);
  try {
    await a.loadModel('plain.glb', await plainBytes()); expect(load).not.toHaveBeenCalled();
    const root = new Group(); root.name = 'Feature';
    root.userData.realvirtual = { EmbedFeatureFixture: {} };
    const bytes = await objectToGlb(root);
    await a.loadModel('feature.glb', bytes); await b.loadModel('feature.glb', bytes);
    await a.loadModel('again.glb', bytes);
    expect(load).toHaveBeenCalledTimes(1); expect(factory).toHaveBeenCalledTimes(2);
    expect(loaded).toHaveBeenCalledTimes(3);
  } finally { a.dispose(); b.dispose(); unregister(); }
});
