// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { collectMainBootSources, mainBootOrderProblems } from './helpers/main-boot-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { bootSharedGlb, type ShareBootViewer } from '../src/core/share/rv-share-boot';
import { setSharedGlbDecryptor } from '../src/core/share/rv-share-decrypt';
import { clearSharedGlb, getSharedGlbSnapshot } from '../src/core/share/rv-share-store';
import { encryptGlb, randomBytes, FRAGMENT_BYTES } from '../src/core/persistence/rv-crypto-utils';
import { getProblems, resetProblemsForTests, SHARE_EXTERNAL_REFERENCE_CODE } from '../src/core/hmi/problems-store';
import { shareGlbBytes } from './helpers/share-glb-fixture';
import viewerSourceFacade from '../src/core/rv-viewer.ts?raw';
import mainBootEntrySource from '../src/main.ts?raw';
const mainBootModules = import.meta.glob<string>('../src/boot/*.ts', { query: '?raw', import: 'default', eager: true });
const mainBootSources = collectMainBootSources(mainBootEntrySource, mainBootModules);
const mainSource = mainBootSources.text;

const viewerSource = [viewerSourceFacade, ...Object.values(import.meta.glob<string>(['../src/core/viewer/*.ts', '../src/core/rv-viewer-features.ts'], { query: '?raw', import: 'default', eager: true }))].join('\n');

const url = 'https://models.example.org/cell.glb';
const referenceNode = (ref: Record<string, unknown>) => ({ extras: { realvirtual: { AssetReference: ref } } });

beforeEach(() => { resetProblemsForTests(); clearSharedGlb(); });
afterEach(() => { resetProblemsForTests(); clearSharedGlb(); vi.restoreAllMocks(); });

describe('share dependency preflight runs before the loader can fetch anything else', () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['absolute reference', { nodes: [referenceNode({ path: 'https://foreign.example.org/part.glb' })] }],
    ['protocol-relative reference', { nodes: [referenceNode({ path: '//foreign.example.org/part.glb' })] }],
    ['relative reference', { nodes: [referenceNode({ path: './part.glb' })] }],
    ['catalog reference', { nodes: [referenceNode({ assetId: 'catalog-part' })] }],
    ['qualified reference', { nodes: [referenceNode({ assetId: 'part', providerId: 'foreign', sourceId: 'library' })] }],
    ['forged placement marker', { nodes: [{ extras: { _rvDeferredPlacement: { occurrence: 'part', resolvedPath: 'https://foreign.example.org/part.glb' } } }] }],
    ['reference inside embedded content', { nodes: [referenceNode({ assetId: 'parent', embedded: true }), referenceNode({ path: 'https://foreign.example.org/child.glb' })] }],
    ['external buffer', { buffers: [{ byteLength: 12, uri: 'https://foreign.example.org/mesh.bin' }] }],
    ['relative buffer', { buffers: [{ byteLength: 12, uri: '../mesh.bin' }] }],
    ['external image', { images: [{ uri: 'https://foreign.example.org/texture.png' }] }],
    ['extension URI', { extensions: { TEST_resource: { uri: '//foreign.example.org/resource' } } }],
  ];
  it.each(cases)('refuses %s without entering loadModel', async (_name, json) => {
    const loadModel = vi.fn<ShareBootViewer['loadModel']>();
    const fetchImpl = vi.fn(async () => new Response(shareGlbBytes(json)));
    const result = await bootSharedGlb({ loadModel }, url, { fetch: { fetchImpl: fetchImpl as typeof fetch } });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/external files/i);
    expect(loadModel).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(getSharedGlbSnapshot().info).toBeNull();
    expect(getProblems()).toEqual([expect.objectContaining({ code: SHARE_EXTERNAL_REFERENCE_CODE, severity: 'error' })]);
  });

  it('applies the same preflight to decrypted bytes', async () => {
    const plain = shareGlbBytes({ nodes: [referenceNode({ path: 'https://foreign.example.org/part.glb' })] });
    const envelope = await encryptGlb(plain, 'password', randomBytes(FRAGMENT_BYTES), { iterations: 1000 });
    const restore = setSharedGlbDecryptor(async () => plain);
    try {
      const loadModel = vi.fn<ShareBootViewer['loadModel']>();
      expect((await bootSharedGlb({ loadModel }, url, {
        fetch: { fetchImpl: vi.fn(async () => new Response(envelope)) as typeof fetch },
      })).ok).toBe(false);
      expect(loadModel).not.toHaveBeenCalled();
      expect(getProblems()[0]?.code).toBe(SHARE_EXTERNAL_REFERENCE_CODE);
    } finally { restore(); }
  });

  it('accepts embedded references and data resources, and retires an earlier refusal', async () => {
    const loadModel = vi.fn<ShareBootViewer['loadModel']>(async () => ({ root: new Object3D() }));
    const viewer: ShareBootViewer = { loadModel };
    await bootSharedGlb(viewer, url, {
      fetch: { fetchImpl: vi.fn(async () => new Response(shareGlbBytes(cases[0]![1]))) as typeof fetch },
    });
    expect(getProblems()).toHaveLength(1);
    const bytes = shareGlbBytes({
      nodes: [referenceNode({ assetId: 'embedded-part', path: 'https://historical.example.org/part.glb', embedded: true })],
      buffers: [{ byteLength: 3, uri: 'data:application/octet-stream;base64,AAAA' }],
      images: [{ uri: 'data:image/png;base64,AAAA' }],
    });
    expect((await bootSharedGlb(viewer, url, {
      fetch: { fetchImpl: vi.fn(async () => new Response(bytes)) as typeof fetch },
    })).ok).toBe(true);
    expect(loadModel).toHaveBeenCalledTimes(1);
    expect(loadModel.mock.calls[0]![1].selfContained).toBe(true);
    expect(getProblems()).toEqual([]);
  });

  it('does not pass malformed GLB bytes or JSON glTF to the loader', async () => {
    const loadModel = vi.fn<ShareBootViewer['loadModel']>();
    const bytes = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' }, buffers: [{ uri: 'https://foreign.example.org/mesh.bin' }] }));
    expect((await bootSharedGlb({ loadModel }, url, {
      fetch: { fetchImpl: vi.fn(async () => new Response(bytes)) as typeof fetch },
    })).ok).toBe(false);
    expect(loadModel).not.toHaveBeenCalled();
  });

  it('wires self-contained shares through both sidecar gates and keeps failures on the share route', () => {
    expect(viewerSource).toContain('loadKinematicsSidecar: options?.selfContained ? false : undefined');
    expect(viewerSource).toContain('options?.selfContained ? Promise.resolve({} as ModelConfig) : loadModelJsonConfig(url)');
    expect(viewerSource).toContain('options?.selfContained ? Promise.resolve({}) : loadModelSettingsConfig(url)');
    const branch = mainSource.slice(mainSource.indexOf('if (decideStartModel({ sceneRouted, urlGlb }).openShare && urlGlb)'), mainSource.indexOf("const urlModel = params.get('model')"));
    expect(branch.indexOf('sceneRouted = true;')).toBeLessThan(branch.indexOf('if (!outcome.ok)'));
  });
});

it('awaits boot phases in main and keeps the guarded constructs in their owning phase', () => {
  expect(mainBootOrderProblems(mainBootSources, [
    ["src/boot/boot-start-model.ts","const urlModel = params.get('model')"],
    ["src/boot/boot-start-model.ts","if (!outcome.ok)"],
    ["src/boot/boot-start-model.ts","if (decideStartModel({ sceneRouted, urlGlb }).openShare && urlGlb)"],
    ["src/boot/boot-start-model.ts","sceneRouted = true;"],
  ])).toEqual([]);
});
