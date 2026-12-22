// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { parseWebStartLayout, RVWebStartLayout } from '../src/core/engine/rv-web-start-layout';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { startLayoutFixture } from './helpers/start-layout-fixture';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { Scene } from 'three';
import { getStructItemFields } from '../src/core/engine/rv-component-registry';

describe('WebStartLayout schema and parsing', () => {
  it('round-trips inspector-authored layout data through GLB without converting mm or px', async () => {
    const { viewer, doc, loaded, owner } = await startLayoutFixture();
    const plugin = new RvExtrasEditorPlugin();
    try {
      plugin.onModelLoaded(loaded, viewer);
      const config = parseWebStartLayout({ CameraPosition: { x: 1200, y: 340, z: -500 },
        CameraFov: 60, Panels: [{ Kind: 'future', X: 20, Y: 30, W: 400, H: 300 }] }).config;
      for (const [field, value] of Object.entries(config)) {
        expect(plugin.updateOverlayField('Cell/Layout', 'WebStartLayout', field, value)).toBe(true);
      }
      expect(owner.userData.realvirtual.WebStartLayout).toMatchObject(config);
      const reloaded = await loadGLB('layout-roundtrip.glb', new Scene(), {
        data: await objectToGlb(viewer.currentModelRoot!), preserveHierarchy: true, loadKinematicsSidecar: false,
      });
      const raw = reloaded.registry.getNode('Cell/Layout')!.userData.realvirtual.WebStartLayout;
      expect(parseWebStartLayout(raw).config).toEqual(config);
    } finally { plugin.dispose(); doc.dispose(); }
  });

  it('uses schema defaults and declares nested references and units', () => {
    const parsed = parseWebStartLayout({});
    expect(parsed.valid).toBe(true);
    expect(parsed.issues).toEqual([]);
    expect(parsed.config).toMatchObject({ Enabled: true, Mode: 'keep', SimState: 'keep', SpeedFactor: 0, UseCamera: false, Panels: [] });
    expect(getStructItemFields('WebStartLayout', 'Panels')?.Target).toEqual({ type: 'componentRef', default: null });
    expect(getStructItemFields('WebStartLayout', 'Panels')?.X).toMatchObject({ unit: 'px', min: 0 });
    expect(RVWebStartLayout.schema.SpeedFactor.unit).toBe('x');
    expect(RVWebStartLayout.schema.CameraFov.unit).toBe('deg');
    expect(RVWebStartLayout.schema.CameraOrthoHeight.unit).toBe('mm');
  });

  it('warns for unknown enums and panel kinds, using only enum defaults', () => {
    const parsed = parseWebStartLayout({ Mode: 'future-mode', Panels: [{ Kind: 'future-panel' }] }, []);
    expect(parsed.valid).toBe(true);
    expect(parsed.config.Mode).toBe('keep');
    expect(parsed.config.Panels[0].Kind).toBe('future-panel');
    expect(parsed.issues.map(issue => issue.severity)).toEqual(['warning', 'warning']);
    expect(parseWebStartLayout({ Panels: [{ Kind: 'registered' }] }, ['registered']).issues).toEqual([]);
  });

  it.each([
    { SpeedFactor: 0.001 }, { SpeedFactor: 101 }, { SpeedFactor: '1' },
    { CameraFov: 9 }, { CameraFov: 121 }, { CameraOrthoHeight: 0.5 },
    { CameraPosition: { x: NaN, y: 0, z: 0 } }, { Panels: [{ X: -1 }] },
    { Panels: [{ Target: 'some/path' }] },
  ])('refuses invalid authored values: %j', raw => {
    expect(parseWebStartLayout(raw).valid).toBe(false);
  });

  it('accepts sentinel zero, limits, and placement addresses without changing camera coordinates', () => {
    const raw = { SpeedFactor: 0.01, CameraFov: 120, CameraOrthoHeight: 1e7,
      CameraPosition: { x: 1000, y: 2000, z: -3000 },
      Panels: [{ Kind: 'registered', Target: { type: 'ComponentReference', componentType: 'WebOperatorPanel', address: 'placement/nested#target' } }] };
    const parsed = parseWebStartLayout(raw, ['registered']);
    expect(parsed.valid).toBe(true);
    expect(parsed.issues).toEqual([]);
    expect(parsed.config.CameraPosition).toEqual(raw.CameraPosition);
    expect(parsed.config.Panels[0].Target).toEqual(raw.Panels[0].Target);
  });

  it('validates raw extras before loader coercion and keeps per-instance defaults independent', () => {
    const node = new Object3D();
    node.userData.realvirtual = { WebStartLayout: { SpeedFactor: 'invalid' } };
    const a = new RVWebStartLayout(node), b = new RVWebStartLayout(new Object3D());
    a.Panels.push({ Kind: 'test', Target: null, Open: true, X: 0, Y: 0, W: 0, H: 0, Collapsed: false });
    expect(b.Panels).toEqual([]);
    expect(parseWebStartLayout(node.userData.realvirtual.WebStartLayout).valid).toBe(false);
  });
});
