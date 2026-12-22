// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** One load route per file: browser ESM registrations must start cold. */
import { describe, it, expect } from 'vitest';
import { coldFixture } from './helpers/integrated-reference-load-fixture';

describe('IntegratedReference before bake on every load route', () => {
  it('embed: its existing lazy core component loader knows the archive before bake', async () => {
    const { bytes, registry } = await coldFixture();
    const { RVEmbedViewer } = await import('../src/embed/rv-embed-viewer');
    const viewer = new RVEmbedViewer({ width: 96, height: 64 });
    try {
      const result = await viewer.loadModel('integrated.glb', bytes);
      expect(registry.getRegisteredSchema('IntegratedReference')).toBeDefined();
      expect(registry.getCapabilities('IntegratedReference').claimsNode).toBe(true);
      expect(result.root.getObjectByName('ArchiveOnly')).toBeDefined();
    } finally { viewer.dispose(); }
  });
});
