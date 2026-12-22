// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Mesh, type MeshBasicMaterial, type Object3D } from 'three';
import { chunkMetaOf, makeRangeProxyGeometry, type BakedAsset, type BakedChunk } from './rv-bake-chunk';
import type { BakeRegistry, PlacementInstance } from './rv-bake-registry';
import { effectivelyVisible } from './rv-pick-backend';
import { segmentBoxUnion, type ChunkRange } from './rv-pick-structure';

/** Render-only range wrappers. Reads the SAME segment owners as picking; no
 * triangle copy, acceleration structure, chunk mutation or bake allocation.
 * Wrappers share ALL attributes (including normals and uber attributes).
 */
export class GhostChunkOverlay {
  private readonly meta: { chunk: BakedChunk; asset: BakedAsset };
  private readonly instance: PlacementInstance | null;
  private readonly meshes: Mesh[] = [];
  private readonly firstSegments: number[] = [];
  private readonly lastSegments: number[] = [];
  private readonly box = new Float64Array(6);
  private readonly range: ChunkRange = { indexStart: 0, indexCount: 0, centerX: 0, centerY: 0, centerZ: 0, radius: 0 };

  constructor(source: Mesh, private readonly parent: Object3D,
    private readonly material: MeshBasicMaterial, private readonly mark: (node: Object3D) => void,
    bake?: Partial<Pick<BakeRegistry, 'instanceOfMesh'>>) {
    this.meta = chunkMetaOf.get(source.geometry)!;
    this.instance = bake?.instanceOfMesh?.(source) ?? null;
  }

  update(): void {
    if (!effectivelyVisible(this.parent)) return;
    const { chunk, asset } = this.meta, pick = chunk.pick, instance = this.instance;
    let used = 0, first = -1;
    // Object3D.visible is written directly: bake.revision tracks structure, not
    // visibility. Keep the owner scan so direct/ancestor changes cannot go stale;
    // unchanged runs reuse their wrappers AND bounds without walking segBox.
    for (let s = 0; s <= pick.segmentCount; s++) {
      const template = s < pick.segmentCount ? asset.nodeTable.nodes[pick.segNode[s]] : undefined;
      // Same missing-owner policy as PickBackend._skipSegment: the mesh's
      // ancestor visibility covers nodes not materialised by this instance.
      const owner = template && (instance ? instance.identity ? template : instance.nodeOf.get(template) : template);
      const visible = s < pick.segmentCount && !instance?.released && (!owner || effectivelyVisible(owner));
      if (visible) { if (first < 0) first = s; continue; }
      if (first < 0) continue;
      const begin = first, last = s - 1;
      first = -1;
      const indexStart = pick.segIndexStart[begin], indexEnd = pick.segIndexStart[last] + pick.segIndexCount[last];
      if (indexEnd <= indexStart) continue;
      let mesh = this.meshes[used];
      if (!mesh || this.firstSegments[used] !== begin || this.lastSegments[used] !== last) {
        const range = this.range, box = this.box;
        range.indexStart = indexStart; range.indexCount = indexEnd - indexStart;
        range.centerX = range.centerY = range.centerZ = range.radius = 0;
        if (segmentBoxUnion(pick, begin, last, box)) {
          const dx = (box[3] - box[0]) * .5, dy = (box[4] - box[1]) * .5, dz = (box[5] - box[2]) * .5;
          range.centerX = box[0] + dx; range.centerY = box[1] + dy; range.centerZ = box[2] + dz;
          range.radius = Math.sqrt(dx * dx + dy * dy + dz * dz);
        }
        if (!mesh) {
          const geometry = makeRangeProxyGeometry(chunk, range);
          for (const [name, attribute] of Object.entries(chunk.geometry.attributes)) geometry.setAttribute(name, attribute);
          mesh = new Mesh(geometry, this.material); this.mark(mesh);
          this.parent.add(mesh); this.meshes.push(mesh);
        } else makeRangeProxyGeometry(chunk, range, mesh.geometry);
        this.firstSegments[used] = begin; this.lastSegments[used] = last;
      }
      mesh.visible = true;
      used++;
    }
    for (let i = used; i < this.meshes.length; i++) this.meshes[i].visible = false;
  }

  dispose(): void {
    for (const mesh of this.meshes) {
      mesh.removeFromParent();
      // Detach shared GPU buffers BEFORE disposal (makeRangeProxyGeometry's
      // contract); only the empty, overlay-owned wrapper is freed here.
      for (const name of Object.keys(mesh.geometry.attributes)) mesh.geometry.deleteAttribute(name);
      mesh.geometry.setIndex(null); mesh.geometry.dispose();
    }
    this.meshes.length = 0;
    this.firstSegments.length = this.lastSegments.length = 0;
  }
}
