// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { BundledBackend } from '../src/core/project/backends/bundled-backend';
import { getProjectStore, resetProjectStore } from '../src/core/project/project-store';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { createTestViewer } from './helpers/create-test-viewer';

/** Self-contained GLB with a named scene and two authored nodes. */
function modelBytes(): ArrayBuffer {
  const json = new TextEncoder().encode(JSON.stringify({
    asset: { version: '2.0' }, scene: 0,
    scenes: [{ name: 'HttpScene', nodes: [0] }],
    nodes: [{ name: 'HttpAssembly', children: [1] }, { name: 'HttpPart', translation: [1, 2, 3] }],
  }));
  const length = (json.length + 3) & ~3;
  const bytes = new ArrayBuffer(20 + length);
  const header = new DataView(bytes);
  header.setUint32(0, 0x46546c67, true);
  header.setUint32(4, 2, true);
  header.setUint32(8, bytes.byteLength, true);
  header.setUint32(12, length, true);
  header.setUint32(16, 0x4e4f534a, true);
  new Uint8Array(bytes, 20).fill(0x20);
  new Uint8Array(bytes, 20, json.length).set(json);
  return bytes;
}

it('opens a project on a page served over plain http with the native revision', async () => {
  resetProjectStore();
  const bytes = modelBytes();
  const manifest = {
    schemaVersion: 2, id: 'prj_sample', name: 'HTTP project', canonicalName: 'http-project',
    kind: 'demo', settings: { defaultModel: 'Assembly.glb' },
    documents: [{ id: 'doc_http', name: 'Assembly', path: 'Assembly.glb' }],
  };
  const requests: string[] = [];
  const backend = new BundledBackend({
    baseUrl: '/', basePath: 'http-project/',
    fetchImpl: async input => {
      const url = String(input);
      requests.push(url);
      if (url === '/http-project/project.json') {
        return new Response(JSON.stringify(manifest), { headers: { 'Content-Type': 'application/json' } });
      }
      if (url === '/http-project/Assembly.glb') {
        return new Response(bytes.slice(0), { headers: { 'Content-Type': 'model/gltf-binary' } });
      }
      return new Response(null, { status: 404 });
    },
  });
  expect(crypto.subtle).toBeDefined();
  const native = await backend.readDocument('Assembly.glb');
  expect(native?.revision).toMatch(/^[a-f0-9]{64}$/);
  requests.length = 0;
  let handle: Awaited<ReturnType<typeof createTestViewer>> | undefined;
  let scenes: SceneStore | undefined;
  const projects = getProjectStore();
  try {
    for (const name of ['subtle', 'randomUUID']) {
      Object.defineProperty(crypto, name, { get: () => undefined, configurable: true });
    }
    expect(crypto.subtle).toBeUndefined();
    expect(crypto.randomUUID).toBeUndefined();
    handle = await createTestViewer('webgl', { desRunner: false });
    scenes = new SceneStore(handle.viewer);
    projects.attachToSceneStore(scenes);
    await projects.resolveActiveProject({ bundledBackend: backend, projectId: manifest.id });
    expect(await projects.hydrateProjectScenes()).toBe(true);
    // Resolve through the store: this invokes the actual backend read and hash.
    const source = await projects.resolveAssetSource('Assembly.glb');
    expect(source?.kind).toBe('bytes');
    expect(source?.revision).toBe(native?.revision);
    await scenes.openDocument('doc_http', { updateUrl: false });
    await handle.viewer.whenSceneReady();
    expect(handle.viewer.scene.getObjectByName('HttpPart')).toBeDefined();
    expect(requests.filter(url => url.endsWith('/Assembly.glb')).length).toBeGreaterThanOrEqual(2);
  } finally {
    for (const name of ['subtle', 'randomUUID'] as const) {
      Reflect.deleteProperty(crypto, name);
    }
    scenes?.dispose();
    handle?.dispose();
    resetProjectStore();
  }
}, 60_000);
