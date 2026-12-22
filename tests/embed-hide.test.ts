// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { Box3, BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { defineRVEmbedElement, type RVEmbedElement, type RVEmbedReadyDetail } from '../src/embed/rv-embed-element';
import { installEmbedBrowserMocks } from './embed-test-kit';

function visibleBounds(root: Object3D): Box3 {
  const bounds = new Box3(); root.updateMatrixWorld(true);
  root.traverseVisible(node => { if ((node as Mesh).isMesh) bounds.union(new Box3().setFromObject(node)); });
  return bounds;
}

it('hides whole subtrees after bake and isolates the same URL with A, B and no hide', async () => {
  const mocks = installEmbedBrowserMocks(); defineRVEmbedElement();
  const root = new Group(); root.name = 'Cell';
  for (const [id, x] of [['a', 0], ['b', 10]] as const) {
    const group = new Group(); group.name = id; group.userData.realvirtual = { NodeId: id };
    // Two levels of children must stay invisible under their authored parent.
    const child = new Group();
    const mesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()); mesh.position.x = x;
    child.add(mesh); group.add(child); root.add(group);
  }
  const bytes = await objectToGlb(root);
  const elements: RVEmbedElement[] = [];
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  try {
    for (const hide of ['#a', '#b', '']) {
      const element = document.createElement('rv-embed') as RVEmbedElement; elements.push(element);
      element.setAttribute('src', '/same-hide-fixture.glb'); element.setAttribute('run', 'manual');
      if (hide) element.setAttribute('hide', hide);
      element.setModelData(bytes.slice(0));
      let detail: RVEmbedReadyDetail | undefined;
      element.addEventListener('rv-ready', event => { detail = (event as CustomEvent<RVEmbedReadyDetail>).detail; }, { once: true });
      document.body.append(element); await element.viewer.play();
      expect(detail).toBeDefined();
      const result = detail!.viewer.loadResult!;
      expect(result.bakedAsset).toBeTruthy();
      expect(result.bakedAsset!.assetId).toBe('/same-hide-fixture.glb' + (hide ? '#hide=' + hide.slice(1) : ''));
      const bounds = visibleBounds(result.root);
      if (hide === '#a') expect(bounds.min.x).toBeGreaterThan(5);
      else if (hide === '#b') expect(bounds.max.x).toBeLessThan(5);
      else { expect(bounds.min.x).toBeLessThan(0); expect(bounds.max.x).toBeGreaterThan(10); }
    }
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('same-hide-fixture'))).toBe(false);
  } finally {
    for (const element of elements) element.remove();
    fetchSpy.mockRestore(); mocks.restore();
    root.traverse(node => { if ((node as Mesh).isMesh) { (node as Mesh).geometry.dispose(); ((node as Mesh).material as MeshStandardMaterial).dispose(); } });
  }
});
