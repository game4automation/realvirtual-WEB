// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { binaryResources } from '../src/core/engine/rv-binary-resources';
import { parseGlbSubtree } from '../src/core/engine/rv-glb-parse';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { bakeIsEmpty } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import type { RvOp } from '../src/core/ops/rv-unified-ops';
import { defaultSceneExtras, parseGlbChunks } from '../src/core/persistence/rv-glb-chunks';

const source = new Uint8Array(readFileSync('public/demo-realvirtual/fmu-demo.glb')).buffer;
const documentId = 'scene-camera-save';
const camera = { px: 0.6, py: 1, pz: 2, tx: -0.2, ty: 0.55, tz: 0, duration: 1, source: 'author' } as const;
const clear: RvOp = { id: 'clear', ts: 1, schemaV: 1, kind: 'setCamera', preset: null, prev: camera };

function extras(bytes: ArrayBuffer | Uint8Array | null) {
  if (!bytes) throw new Error('Expected a saved GLB');
  return defaultSceneExtras(parseGlbChunks(bytes).json)!.realvirtual as Record<string, unknown>;
}

// Exercise the actual save options on both projections, with only the byte
// sources and document state supplied in memory. No project or draft writes.
function writers(ops: RvOp[], authored?: ArrayBuffer) {
  return Object.assign(Object.create(SceneStore.prototype), {
    _doc: { ops },
    _viewer: { registry: new NodeRegistry() },
    _settings: { gridSizeMm: 500 },
    _ensureBaseBytes: async () => source.slice(0),
    _authoredSource: async () => authored,
  }) as {
    _bakeCurrent(): Promise<Uint8Array | null>;
    _bakeAuthoredTree(): Promise<Uint8Array | null>;
  };
}

afterEach(() => {
  binaryResources.releaseDocument(documentId);
  vi.unstubAllGlobals();
});

describe('SceneCamera on document save', () => {
  it('keeps the file preset when layout capture writes start settings', async () => {
    expect(extras(source).SceneCamera).toEqual(camera);
    const saved = extras(await writers([{
      id: 'capture', ts: 1, schemaV: 1, kind: 'setRootComponentField',
      component: 'SceneSettings', field: 'StartUseCamera', value: true, prev: undefined,
    }])._bakeCurrent());
    expect(saved.SceneSettings).toMatchObject({ StartUseCamera: true });
    expect(saved.SceneCamera).toEqual(camera);
    expect(saved.DocumentInfo).toEqual(extras(source).DocumentInfo);
  });

  it('keeps the preset through editor handover, Showcase export and the final file-level bake', async () => {
    // GLTFExporter reads its binary blob with the browser FileReader API.
    vi.stubGlobal('FileReader', class {
      result: ArrayBuffer | null = null;
      onloadend?: () => void;
      readAsArrayBuffer(blob: Blob): void {
        void blob.arrayBuffer().then(bytes => { this.result = bytes; this.onloadend?.(); });
      }
    });
    const handover = await writers([])._bakeCurrent();
    expect(extras(handover).SceneCamera).toEqual(camera);
    const root = await parseGlbSubtree(new Uint8Array(handover!).buffer, documentId);
    root.userData.realvirtual.Showcase = { Category: 'process-industry' };
    const exported = await exportAssetGlb(root, 'FMU Demo');
    expect(extras(exported).SceneCamera).toEqual(camera);
    const saved = extras(await writers([], exported)._bakeAuthoredTree());
    expect(saved.Showcase).toEqual(root.userData.realvirtual.Showcase);
    expect(saved.SceneCamera).toEqual(camera);
    expect(saved.DocumentInfo).toEqual(extras(source).DocumentInfo);
    expect(extras(await writers([clear], exported)._bakeAuthoredTree())).not.toHaveProperty('SceneCamera');
  });

  it('clears only on explicit request and respects a later setCamera', async () => {
    expect(bakeIsEmpty(materialise([clear]))).toBe(false);
    expect(extras(await writers([clear])._bakeCurrent())).not.toHaveProperty('SceneCamera');
    const preset = { ...camera, px: 9 };
    const set: RvOp = { id: 'set', ts: 2, schemaV: 1, kind: 'setCamera', preset, prev: null };
    expect(extras(await writers([clear, set])._bakeCurrent()).SceneCamera).toEqual(preset);
  });
});
