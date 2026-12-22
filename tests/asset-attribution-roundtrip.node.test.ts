// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { encodeByteGlb } from './helpers/native-byte-glb';
import { parseGlbSubtree } from '../src/core/engine/rv-glb-parse';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';

const attribution = { Creator: 'Synthetic vendor', License: 'CC-BY-4.0',
  LicenseUrl: 'https://creativecommons.org/licenses/by/4.0/', SourceUrl: 'https://example.com/asset',
  Package: 'synthetic', Revision: '1234', Changes: 'Converted and kinematized by realvirtual' };

beforeEach(() => {
  class NodeFileReader {
    result: ArrayBuffer | null = null;
    onloadend?: () => void;
    onerror?: (error: unknown) => void;
    readAsArrayBuffer(blob: Blob): void {
      void blob.arrayBuffer().then(bytes => { this.result = bytes; this.onloadend?.(); }).catch(error => this.onerror?.(error));
    }
  }
  vi.stubGlobal('FileReader', NodeFileReader);
});
afterEach(() => vi.unstubAllGlobals());

describe('AssetAttribution (plan-2632)', () => {
  it('keeps every credit field through save/reload and a copy into another document', async () => {
    const bytes = encodeByteGlb({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }],
      nodes: [{ name: 'Credited', extras: { realvirtual: { AssetAttribution: attribution } } }] });
    const root = await parseGlbSubtree(bytes);
    const saved = await exportAssetGlb(root, 'Credited');
    const reloaded = await parseGlbSubtree(saved);
    expect(reloaded.userData.realvirtual.AssetAttribution).toEqual(attribution);
    const other = new Group(); other.name = 'Other'; other.add(reloaded.clone(true));
    const copied = await parseGlbSubtree(await exportAssetGlb(other, 'Other'));
    expect(copied.getObjectByName('Credited')!.userData.realvirtual.AssetAttribution).toEqual(attribution);
  });

});
