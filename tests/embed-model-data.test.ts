// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { defineRVEmbedElement, type RVEmbedElement } from '../src/embed/rv-embed-element';
import { installEmbedBrowserMocks } from './embed-test-kit';
import { plainBytes } from './helpers/nested-placement-fixture';
it('boots supplied bytes without requesting the src URL', async () => {
  const mocks = installEmbedBrowserMocks(); defineRVEmbedElement();
  const element = document.createElement('rv-embed') as RVEmbedElement;
  element.setAttribute('src', '/must-not-be-downloaded.glb'); element.setAttribute('run', 'manual');
  element.setModelData(await plainBytes());
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  try {
    document.body.append(element); await element.viewer.play();
    expect(fetchSpy.mock.calls.some(([url]) => String(url).includes('must-not-be-downloaded'))).toBe(false);
  } finally { element.remove(); fetchSpy.mockRestore(); mocks.restore(); }
});


it('invalidates supplied bytes on src change and loads the second GLB', async () => {
  const { Group } = await import('three');
  const { objectToGlb } = await import('../src/core/import/rv-import-object');
  const { dataUrlOf } = await import('./helpers/nested-placement-fixture');
  const a = new Group(); a.name = 'ModelA';
  const b = new Group(); b.name = 'ModelB';
  const mocks = installEmbedBrowserMocks(); defineRVEmbedElement();
  const element = document.createElement('rv-embed') as RVEmbedElement;
  element.setAttribute('run', 'manual'); element.setAttribute('src', 'a.glb');
  element.setModelData(await objectToGlb(a));
  element.setAttribute('src', dataUrlOf(await objectToGlb(b)));
  try {
    document.body.append(element); await element.viewer.play();
    const engine = (element as unknown as { engine: import('../src/embed/rv-embed-viewer').RVEmbedViewer }).engine;
    expect(engine.scene.getObjectByName('ModelB')).toBeDefined();
    expect(engine.scene.getObjectByName('ModelA')).toBeUndefined();
  } finally { element.remove(); mocks.restore(); }
});
