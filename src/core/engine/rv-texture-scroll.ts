// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-texture-scroll.ts — the UV-scroll primitive shared by `TransportSurface`
 * and `RibbonPath` (plan-459, Phase 3).
 *
 * Extracted VERBATIM from `RVTransportSurface._initTextureAnimation()` /
 * `_updateLinearTexture()`: same clone-per-mesh model, same `RepeatWrapping`,
 * same "accumulate an offset, never rebuild geometry" contract. The conveyor's
 * behaviour is unchanged by construction — the regression proof is that
 * `transport-surface-direction.test.ts` and `transport-surface-centering.test.ts`
 * keep passing untouched.
 *
 * ## Texture clones and material ownership
 *
 * `Texture.clone()` shares the `image` (the GPU upload) and copies only the
 * sampler state, so N conveyors carrying the same belt texture still cost ONE
 * upload while each scrolls independently. Materials stay shared within one
 * owner; a material already scrolled by another owner needs a private copy.
 *
 * The clones are owned by whoever created them: {@link disposeScrollableMaps}
 * exists because a `RibbonPath` builds a band material per model load, and a model
 * switch must give the clones back (the E2E leak check in plan §9.9 measures
 * `renderer.info.memory.textures`). `TransportSurface` restores its prepared
 * targets on disposal, freeing its texture, material and still-face copies.
 */

import { disposeComponentOnce } from './rv-dispose-component';
import { BufferAttribute, BufferGeometry, Quaternion, RepeatWrapping, Vector3 } from 'three';
import type { Material, Mesh, Object3D, Texture } from 'three';
import { traverseMeshes } from './rv-traverse-utils';
import { directionToGltfAxis, DriveDirection } from './rv-coordinate-utils';
import { isChunkMesh } from './rv-node-classification';
import { materialLayers } from './rv-material-layer-hooks';

/** A material that may carry a scrollable colour map. */
interface MappedMaterial extends Material {
  map?: Texture | null;
}

/** `Texture.userData` key: the offset a reset returns to (plan-2279 F1/R1 #6). */
export const RV_BASE_OFFSET_KEY = 'rvBaseOffset';
/** `Texture.userData` key: this texture is scrolled at runtime by its owner
 *  (plan-2279 F3) — a runtime clone of the mesh must not share it. */
export const RV_SCROLLED_KEY = 'rvScrolled';

/** Options of {@link cloneScrollableMaps} (plan-2279 Phase 1). */
export interface ScrollableMapOptions {
  /** Only material slots for which this answers true are cloned and scrolled. */
  materialFilter?: (material: Material) => boolean;
  /** Repeat multiplier (U, V) applied on top of the authored repeat. Default (1, 1). */
  tiling?: { u: number; v: number };
  /** Offset added to the authored offset; the sum is the reset base. Default (0, 0). */
  offset?: { u: number; v: number };
  /** Only meshes for which this answers true are touched (plan-2333 R1-1: never a chunk). */
  meshFilter?: (mesh: Mesh) => boolean;
  /**
   * The map was authored in Unity UV (UnityGLTF exports v_gltf = 1 - v_unity): tiling V
   * about the glTF origin also moves the print, so the base V offset gets the extra
   * `authoredRepeatV·(1 - tiling.v)` (offset_gltf = 1 - repeat - offset_unity). `offset.v`
   * itself must already be a glTF value. Default false.
   */
  flipVTiling?: boolean;
}

/** Stamp the scroll state on a fresh map clone: wrapping, tiling, base offset. */
function prepareScrollClone(tex: Texture, opts: ScrollableMapOptions | undefined): void {
  tex.wrapS = RepeatWrapping;
  tex.wrapT = RepeatWrapping;
  const authoredRepeatV = tex.repeat.y;
  if (opts?.tiling) tex.repeat.set(tex.repeat.x * opts.tiling.u, tex.repeat.y * opts.tiling.v);
  if (opts?.offset || (opts?.flipVTiling && opts.tiling)) {
    const du = opts.offset?.u ?? 0;
    const dv = (opts.offset?.v ?? 0)
      + (opts.flipVTiling ? authoredRepeatV * (1 - (opts.tiling?.v ?? 1)) : 0);
    tex.offset.set(tex.offset.x + du, tex.offset.y + dv);
  }
  tex.userData[RV_BASE_OFFSET_KEY] = [tex.offset.x, tex.offset.y];
  tex.userData[RV_SCROLLED_KEY] = true;
}

/**
 * Clone every colour map under `root` into an independently scrollable texture,
 * write the clone back onto its material, and return the clones.
 *
 * Meshes without a `map` contribute nothing — the caller decides whether that is
 * a problem (a conveyor logs it; a `RibbonPath` falls back to a procedural texture
 * so the web is never a motionless grey ribbon).
 *
 * plan-2279: `opts` narrows the slots (material filter) and applies tiling and a
 * base offset; the base offset (authored + `opts.offset`) is what
 * {@link resetMapOffsets} returns to — never (0, 0), which would wipe an
 * authored `KHR_texture_transform` offset.
 */
export function cloneScrollableMaps(root: Object3D, opts?: ScrollableMapOptions): Texture[] {
  return prepareTargets(root, opts ?? {}, null).maps;
}

/** Authored samplers stay outside userData, including when another owner clones a runtime map. */
const SOURCE_MAPS = new WeakMap<Texture, Texture>();
interface SharedMap { material: MappedMaterial; source: Texture; runtime: Texture }
const SHARED_MAPS = new WeakMap<Material, SharedMap>();
const MAP_RESTORE = new WeakMap<Texture[], () => void>();
const sourceMap = (tex: Texture): Texture => SOURCE_MAPS.get(tex) ?? tex;

/** Add `(du, dv)` to the offset of every map. Allocation-free. */
export function scrollMaps(maps: readonly Texture[], du: number, dv: number): void {
  for (const tex of maps) {
    tex.offset.x += du;
    tex.offset.y += dv;
  }
}

/** Reset every map offset to its base — the authored state after a reset.
 *  The base is the stamp {@link cloneScrollableMaps} left (plan-2279 R1 #6);
 *  a map without a stamp returns to `(0, 0)` as before. */
export function resetMapOffsets(maps: readonly Texture[]): void {
  for (const tex of maps) {
    const base = tex.userData?.[RV_BASE_OFFSET_KEY] as [number, number] | undefined;
    if (Array.isArray(base)) tex.offset.set(base[0], base[1]);
    else tex.offset.set(0, 0);
  }
}

/** Dispose every clone. Only for owners that CREATED the clones (see header). */
export function disposeScrollableMaps(maps: Texture[]): void {
  const restore = MAP_RESTORE.get(maps);
  if (restore) { restore(); return; }
  for (const tex of maps) tex.dispose();
  maps.length = 0;
}

/** Map slots a scrolled material moves together (plan-675, SOL R1 #10). */
const SCROLL_SLOTS = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap'] as const;

/**
 * plan-675 (spike S1): clone a SHARED material for one owner together with its
 * maps, so the owner can scroll them without touching anybody else — the
 * template material and its maps stay exactly as they were. Every map slot is
 * cloned (one clone per distinct texture: an ORM texture in both the roughness
 * and the metalness slot stays ONE clone), `RepeatWrapping`, image shared (one
 * GPU upload). The caller owns material and maps and disposes them.
 *
 * Unlike {@link cloneScrollableMaps} this never writes into the source
 * material — that is what makes per-placement isolation possible on chunk
 * materials the bake shares between every instance of an asset.
 */
export function cloneMaterialWithScrollableMaps(source: Material): { material: Material; maps: Texture[] } {
  const material = materialLayers.base(source).clone();
  const slots = material as unknown as Record<string, Texture | null | undefined>;
  const cloneOf = new Map<Texture, Texture>();
  const maps: Texture[] = [];
  for (const slot of SCROLL_SLOTS) {
    const src = slots[slot];
    if (!src) continue;
    let tex = cloneOf.get(src);
    if (!tex) {
      tex = src.clone();
      tex.wrapS = RepeatWrapping;
      tex.wrapT = RepeatWrapping;
      if (src.image) tex.needsUpdate = true;
      cloneOf.set(src, tex);
      maps.push(tex);
    }
    slots[slot] = tex;
  }
  return { material, maps };
}

/** Stamp a map clone made elsewhere with the scroll state (tiling, base offset). */
export function prepareScrollableMap(tex: Texture, opts?: ScrollableMapOptions): void {
  prepareScrollClone(tex, opts);
  if (tex.image) tex.needsUpdate = true;
}

const _a = new Vector3();
const _b = new Vector3();
const _c = new Vector3();

/**
 * plan-2279 F2: split a geometry's triangles into two material groups — group 0
 * the triangles that scroll, group 1 those whose face normal is parallel to
 * `axis` (|cos| ≥ `cosLimit`, e.g. the end faces of a roll whose axis that is).
 *
 * For a SINGLE-material mesh only (the caller checks): existing groups are
 * ignored, as the renderer ignores them for a single material.
 * Returns a NEW indexed geometry (attributes shared with the source, index and
 * groups own) or `null` when no triangle is static or it has no positions. The authored triangle order inside each group
 * is kept; the caller owns the result. Init-time only — allocates.
 */
export function splitStaticFaces(
  geometry: BufferGeometry,
  axis: Vector3,
  cosLimit = Math.cos(Math.PI / 6),
): BufferGeometry | null {
  const pos = geometry.getAttribute('position');
  if (!pos) return null;
  const index = geometry.getIndex();
  const total = index ? index.count : pos.count;
  const tris = Math.floor(total / 3);
  if (tris === 0) return null;
  const at = (k: number): number => (index ? index.getX(k) : k);
  const scroll: number[] = [];
  const still: number[] = [];
  const n = axis.clone().normalize();
  for (let t = 0; t < tris; t++) {
    const i0 = at(t * 3); const i1 = at(t * 3 + 1); const i2 = at(t * 3 + 2);
    _a.fromBufferAttribute(pos, i0);
    _b.fromBufferAttribute(pos, i1).sub(_a);
    _c.fromBufferAttribute(pos, i2).sub(_a);
    _b.cross(_c);
    const len = _b.length();
    const cos = len > 0 ? Math.abs(_b.dot(n)) / len : 0;
    const target = cos >= cosLimit ? still : scroll;
    target.push(i0, i1, i2);
  }
  if (still.length === 0) return null;
  const out = new BufferGeometry();
  for (const name of Object.keys(geometry.attributes)) out.setAttribute(name, geometry.getAttribute(name));
  out.morphAttributes = geometry.morphAttributes;
  out.name = geometry.name;
  out.userData = { ...geometry.userData };
  const all = new Uint32Array(scroll.length + still.length);
  all.set(scroll, 0);
  all.set(still, scroll.length);
  out.setIndex(new BufferAttribute(all, 1));
  out.clearGroups();
  if (scroll.length > 0) out.addGroup(0, scroll.length, 0);
  out.addGroup(scroll.length, still.length, 1);
  return out;
}

/** Map slots that may hold a scrolled texture. */
const FREEZE_SLOTS = SCROLL_SLOTS;

/**
 * plan-2279 F3: give every mesh under `root` (a runtime clone) its own copy of a
 * material whose map is SCROLLED by its owner, with the map offsets frozen at
 * this moment — the clone keeps the print it had when it was made, while the
 * template's texture scrolls on. Materials without a scrolled map stay shared
 * (one material for N clones, as before). Returns the disposer of the copies,
 * or `null` when nothing had to be copied. Texture copies share the image.
 */
export function freezeScrolledMaterials(root: Object3D): { dispose(): void } | null {
  const owned: Array<Material | Texture> = [];
  const copyOf = new Map<Material, Material>();
  const freeze = (src: Material): Material => {
    const slots = src as unknown as Record<string, Texture | null | undefined>;
    let scrolled = false;
    for (const slot of FREEZE_SLOTS) if (slots[slot]?.userData?.[RV_SCROLLED_KEY] === true) scrolled = true;
    if (!scrolled) return src;
    let copy = copyOf.get(src);
    if (copy) return copy;
    copy = src.clone();
    const out = copy as unknown as Record<string, Texture | null | undefined>;
    const texCopy = new Map<Texture, Texture>();
    for (const slot of FREEZE_SLOTS) {
      const tex = slots[slot];
      if (!tex) continue;
      let t = texCopy.get(tex);
      if (!t) {
        t = tex.clone();
        delete t.userData[RV_SCROLLED_KEY];
        if (tex.image) t.needsUpdate = true;
        texCopy.set(tex, t);
        owned.push(t);
      }
      out[slot] = t;
    }
    copyOf.set(src, copy);
    owned.push(copy);
    return copy;
  };
  root.traverse((o) => {
    const mesh = o as Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    mesh.material = Array.isArray(mesh.material) ? mesh.material.map(freeze) : freeze(mesh.material);
  });
  if (owned.length === 0) return null;
  let disposed = false;
  return {
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const r of owned) r.dispose();
      owned.length = 0;
    },
  };
}

// ── plan-2333: the shared scroll-target preparation ────────────────────────

/** The still-face axis a scroll owner declares (Unity convention, owner-local). */
export type StaticFaceAxisName = 'None' | 'X' | 'Y' | 'Z';

/** Options of {@link prepareScrollTargets}. */
export interface ScrollTargetOptions {
  /** Only material slots with exactly this name scroll; '' / absent = every textured slot. */
  materialName?: string;
  /** Faces whose normal is parallel to this owner-local axis (Unity convention) keep a still print. */
  staticFaceAxis?: StaticFaceAxisName;
  /** Repeat multiplier (U, V) on top of the authored repeat. Default (1, 1). */
  tiling?: { u: number; v: number };
  /** Offset added to the authored offset; the sum is the base the scroll is relative to. Default (0, 0). */
  offset?: { u: number; v: number };
  /** Unity-authored map: add the V tiling base correction (see {@link ScrollableMapOptions.flipVTiling}). Default false. */
  flipVTiling?: boolean;
  /**
   * `false` (TransportSurface): the first owner writes its map onto the shared
   * material; later owners copy that material before writing. Still faces use
   * separate materials. Restore puts the authored slots and samplers back and
   * frees only this owner's copies.
   *
   * `true` (DriveTextureScrolling): every scrolled slot gets a material clone OWNED by
   * the caller, the original materials, maps and geometries are never touched, and
   * {@link ScrollTargets.restore} puts the originals back and frees every clone. That
   * is what makes a re-configuration idempotent (clone again from the untouched
   * original — tiling never multiplies twice) and keeps two placements independent.
   */
  own?: boolean;
  /** Called once per chunk mesh with a scrollable slot that was skipped (bake-picking 10/11). */
  onChunkSkipped?: (mesh: Mesh) => void;
}

/** What {@link prepareScrollTargets} prepared. */
export interface ScrollTargets {
  /** The scrolled map clones, each stamped with its base offset. */
  readonly maps: Texture[];
  /** Restore the original materials, samplers and geometries and dispose this
   *  owner's clones (idempotent in both modes). */
  restore(): void;
}

/** The owner-local glTF axis of a still-face declaration, or null for `None`. */
function staticAxisOf(name: StaticFaceAxisName | undefined): Vector3 | null {
  if (name === 'X') return directionToGltfAxis(DriveDirection.LinearX);
  if (name === 'Y') return directionToGltfAxis(DriveDirection.LinearY);
  if (name === 'Z') return directionToGltfAxis(DriveDirection.LinearZ);
  return null;
}

/** Does any slot of `mesh` carry a map the filter accepts? */
function hasScrollableSlot(mesh: Mesh, filter: ((m: Material) => boolean) | undefined): boolean {
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  for (const m of mats) {
    if ((m as MappedMaterial)?.map && (!filter || filter(m))) return true;
  }
  return false;
}

/**
 * plan-2333 — the scroll targets of one owner under `root`, extracted from
 * `RVTransportSurface._initTextureAnimation` / `_splitStillFaces` (plan-2279) so
 * TransportSurface and DriveTextureScrolling share one implementation.
 *
 * Material filter, tiling, base offset and still faces work exactly as before. New
 * (R1-1): a CHUNK mesh is never touched — no split, no material or map clone. A chunk
 * is shared by every instance of its baked asset and its index order is data
 * (bake-picking 10/11); only meshes the bake left individual (keep meshes) scroll.
 * Init-time only — allocates.
 */
export function prepareScrollTargets(root: Object3D, opts: ScrollTargetOptions = {}): ScrollTargets {
  const name = typeof opts.materialName === 'string' ? opts.materialName.trim() : '';
  const materialFilter = name ? (m: Material) => m.name === name : undefined;
  const reported = new Set<Mesh>();
  const meshFilter = (mesh: Mesh): boolean => {
    if (!isChunkMesh(mesh)) return true;
    if (opts.onChunkSkipped && !reported.has(mesh) && hasScrollableSlot(mesh, materialFilter)) {
      reported.add(mesh);
      opts.onChunkSkipped(mesh);
    }
    return false;
  };
  const mapOpts: ScrollableMapOptions = { materialFilter, tiling: opts.tiling, offset: opts.offset, meshFilter, flipVTiling: opts.flipVTiling };
  return prepareTargets(root, mapOpts, staticAxisOf(opts.staticFaceAxis), opts.own);
}

/** The axis in the frame of `mesh`, from the owner-local `axis` (scratch `out`). */
function meshLocalAxis(mesh: Mesh, axis: Vector3, out: Vector3, rootQuat: Quaternion, meshQuat: Quaternion): Vector3 {
  out.copy(axis).applyQuaternion(rootQuat);
  mesh.getWorldQuaternion(meshQuat).invert();
  return out.applyQuaternion(meshQuat);
}

/** The authored material and geometry a scroll owner displaced on a mesh. */
interface AuthoredSlot { material: Mesh['material']; geometry: BufferGeometry; owner: object }

/**
 * Both modes: mesh → the AUTHORED material and geometry it carried before the first
 * owner put its runtime clones on it. A WeakMap, never `userData`: whatever sits in
 * `userData` is written into a file by the exporter. Read by
 * {@link withAuthoredScrollTargets}, so an export of a running tree writes what was
 * authored and never the scroll state (bake-picking 13, plan-2333 review).
 */
const AUTHORED = new WeakMap<Mesh, AuthoredSlot>();

/**
 * plan-2333 review: put the AUTHORED materials and geometries back on every mesh under
 * `root` a scroll owner currently holds, for the duration of an export of the running
 * tree; `restore()` gives the runtime clones back (idempotent). The scroll clones —
 * applied tiling, configured offset, the moving offset, still-face splits — are runtime
 * content and never reach a document: after a reload the component derives them again
 * from the authored state, so they would otherwise compound (zoom 1.25 → 1.5625).
 * Allocation only for the meshes that are actually swapped.
 */
export function withAuthoredScrollTargets(root: Object3D): { restore(): void } {
  const swapped: Array<{ mesh: Mesh; material: Mesh['material']; geometry: BufferGeometry; authored: AuthoredSlot }> = [];
  const samplers = new Set<SharedMap>();
  root.traverse((o) => {
    const mesh = o as Mesh;
    if (!mesh.isMesh) return;
    const authored = AUTHORED.get(mesh);
    if (!authored) return;
    swapped.push({ mesh, material: mesh.material, geometry: mesh.geometry, authored });
    mesh.material = authored.material;
    mesh.geometry = authored.geometry;
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const s = SHARED_MAPS.get(mat);
      if (!s || s.material.map !== s.runtime) continue;
      samplers.add(s);
      s.material.map = s.source;
    }
  });
  let restored = false;
  return {
    restore(): void {
      if (restored) return;
      restored = true;
      for (const s of samplers) {
        if (SHARED_MAPS.get(s.material) === s && s.material.map === s.source) s.material.map = s.runtime;
      }
      for (let i = swapped.length - 1; i >= 0; i--) {
        const s = swapped[i];
        // The owner may have released (dispose, re-configuration) while the export
        // ran: its originals are back already and its clones are freed — keep them.
        if (AUTHORED.get(s.mesh) !== s.authored) continue;
        if (s.mesh.material !== s.authored.material || s.mesh.geometry !== s.authored.geometry) continue;
        s.mesh.material = materialLayers.live(s.material);
        s.mesh.geometry = s.geometry;
      }
      swapped.length = 0;
    },
  };
}

/** Owned mode of {@link prepareScrollTargets} (see {@link ScrollTargetOptions.own}), and shared owners. */
function prepareTargets(root: Object3D, opts: ScrollableMapOptions, axis: Vector3 | null, own = false): ScrollTargets {
  const maps: Texture[] = [];
  const owned: Array<Material | Texture | BufferGeometry> = [];
  const shared: SharedMap[] = [];
  const originals: Array<{ mesh: Mesh; material: Mesh['material']; geometry: BufferGeometry }> = [];
  const scrolledOf = new Map<Material, Material>();
  const stillOf = new Map<Material, Material>();
  const filter = opts.materialFilter;
  const material = (src: Material, scroll = true, separate = own): Material => {
    src = materialLayers.base(src);
    const copies = scroll ? scrolledOf : stillOf;
    // A material shared by two meshes under the same surface is cloned once.
    let copy = copies.get(src) as MappedMaterial | undefined;
    if (copy) return copy;
    const original = (src as MappedMaterial).map!;
    const source = sourceMap(original);
    copy = separate || !scroll || original.userData[RV_SCROLLED_KEY] === true ? src.clone() : src;
    if (copy !== src) owned.push(copy);
    let tex = source;
    if (scroll) {
      tex = source.clone();
      prepareScrollableMap(tex, opts);
      SOURCE_MAPS.set(tex, source);
      maps.push(tex);
      owned.push(tex);
      if (copy === src) {
        const slot = { material: copy, source: original, runtime: tex };
        SHARED_MAPS.set(src, slot);
        shared.push(slot);
      }
    }
    copy.map = tex;
    copies.set(src, copy);
    return copy;
  };
  let rootQuat: Quaternion | null = null;
  const meshQuat = new Quaternion();
  const local = new Vector3();
  const owner = {};
  traverseMeshes(root, (mesh) => {
    if (opts.meshFilter && !opts.meshFilter(mesh)) return;
    if (!hasScrollableSlot(mesh, filter)) return;
    originals.push({ mesh, material: materialLayers.bases(mesh.material), geometry: mesh.geometry });
    // The first owner of a mesh records what was authored; a nested owner sees the
    // outer owner's clones as its "original" and must not overwrite that record.
    if (!AUTHORED.has(mesh)) AUTHORED.set(mesh, { material: materialLayers.bases(mesh.material), geometry: mesh.geometry, owner });
    const mat = mesh.material;
    /**
     * plan-2279 F2 (shared mode, verbatim from TransportSurface): every single-material
     * textured mesh gets its triangles parallel to `axis` in a second slot that keeps a
     * copy of the ORIGINAL (unscrolled) material; slot 0 gets a copy with its own scrolled
     * map. The mesh gets its own geometry (index and groups) - a keep mesh, never a chunk.
     * Previously returned the materials the following clone pass must skip; preparation
     * now selects those copies directly in the same traversal.
     */
    if (axis && !Array.isArray(mat)) {
      if (!rootQuat) {
        root.updateWorldMatrix(true, true);
        rootQuat = root.getWorldQuaternion(new Quaternion());
      }
      const split = splitStaticFaces(mesh.geometry, meshLocalAxis(mesh, axis, local, rootQuat, meshQuat));
      if (split) {
        owned.push(split);
        mesh.geometry = split;
        // The still slot gets its own copy (map shared, unscrolled), so another mesh that
        // shares the original material keeps scrolling (plan-2279 review #7).
        // The still slots keep the original material and its unscrolled map; the
        // split's scroll copies already carry their own scrolled map.
        mesh.material = [material(mat, true, true), material(mat, false)]; // slot 0 already has its own scrolled map
        return;
      }
    }
    if (Array.isArray(mat)) {
      const next = mat.map((m) => ((m as MappedMaterial)?.map && (!filter || filter(m)) ? material(m) : m));
      if (next.some((m, i) => m !== mat[i])) mesh.material = next;
    } else mesh.material = material(mat);
  });
  let restored = false;
  const restore = (): void => {
    if (restored) return;
    restored = true;
    for (let i = originals.length - 1; i >= 0; i--) {
      const o = originals[i];
      o.mesh.material = materialLayers.bases(o.material);
      o.mesh.geometry = o.geometry;
      if (AUTHORED.get(o.mesh)?.owner === owner) AUTHORED.delete(o.mesh);
    }
    for (const s of shared) {
      if (s.material.map === s.runtime) s.material.map = s.source;
      if (SHARED_MAPS.get(s.material) === s) SHARED_MAPS.delete(s.material);
    }
    for (const r of owned) r.dispose();
    originals.length = owned.length = shared.length = maps.length = 0;
    MAP_RESTORE.delete(maps);
  };
  MAP_RESTORE.set(maps, restore);
  return { maps, restore };
}

/**
 * plan-2333 F2: set every map to an ABSOLUTE offset `base + (du, dv)`, wrapped into
 * [0, 1) (RepeatWrapping makes that invisible; it keeps the float small over a long
 * run). The base is the stamp the preparation left (authored offset + configured
 * offset). Allocation-free.
 */
export function setMapOffsets(maps: readonly Texture[], du: number, dv: number): void {
  for (let i = 0; i < maps.length; i++) {
    const tex = maps[i];
    const base = tex.userData?.[RV_BASE_OFFSET_KEY] as [number, number] | undefined;
    const u = (base ? base[0] : 0) + du;
    const v = (base ? base[1] : 0) + dv;
    tex.offset.x = u - Math.floor(u);
    tex.offset.y = v - Math.floor(v);
  }
}

// ── plan-2333: the viewer-owned scroller tick ─────────────────────────────

/** A per-tick texture scroller (DriveTextureScrolling) as {@link TextureScrollManager} sees it. */
export interface TextureScroller {
  /** Follow the current drive position; true when an offset changed (render dirty). */
  update(): boolean;
  /** Re-derive the offset from the (already reset) drive position. */
  reset(): void;
  /** Restore the originals, free the clones, leave the manager. */
  dispose(): void;
}

/**
 * Viewer-owned registry of texture scrollers (plan-2333), same shape as the
 * `RibbonManager`: the viewer owns it and threads it through the init context, the
 * scrollers register THEMSELVES. `CoreSubsystems.visuals()` calls {@link update}
 * AFTER the drive stage; `RVViewer.resetSimulation()` calls {@link resetAll} AFTER
 * the drive resets (never from the `simulation-reset` event, which fires before
 * them); `clearModel()` calls {@link clear}.
 */
export class TextureScrollManager {
  private readonly _items: TextureScroller[] = [];

  /** Number of registered scrollers (diagnostics, tests). */
  get size(): number { return this._items.length; }

  //! Registers a scroller once.
  register(item: TextureScroller): void {
    if (!this._items.includes(item)) this._items.push(item);
  }

  //! Removes a scroller (no-op when unknown).
  unregister(item: TextureScroller): void {
    const i = this._items.indexOf(item);
    if (i >= 0) this._items.splice(i, 1);
  }

  //! Advances every scroller; true when any offset changed.
  update(): boolean {
    let dirty = false;
    for (let i = 0; i < this._items.length; i++) if (this._items[i].update()) dirty = true;
    return dirty;
  }

  //! Re-derives every offset from the reset drive positions.
  resetAll(): void {
    for (let i = 0; i < this._items.length; i++) this._items[i].reset();
  }

  //! Disposes every scroller (model switch): originals back, clones freed, list empty.
  clear(seen = new Set<unknown>()): void {
    const items = this._items.slice();
    for (const item of items) disposeComponentOnce(item, seen);
    this._items.length = 0;
  }
}
