// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-drive-texture-scrolling.ts — `DriveTextureScrolling` (plan-2333).
 *
 * A purely visual component: the colour maps of the meshes below its node scroll
 * with the POSITION of a referenced drive, absolutely:
 *
 *   offset = authored offset + correction + position × (scrollSpeedX, scrollSpeedY)
 *
 * in UNITY UV convention in rv_extras (V up). At runtime scrollSpeedY and correction.y hold
 * the glTF value (negated once by the schema keyword `unityUv`); the three.js V offset is
 *   1 - repeat - (unity offset) = authoredOffset + (authoredRepeat·(1 - zoom.y) - correction.y_unity)
 *                                 - position·scrollSpeedY_unity
 * i.e. the base carries the tiling correction (`prepareScrollTargets({flipVTiling})`).
 *
 * wrapped into [0, 1). A stopped drive stops the print, a simulation reset returns it
 * with the drive, and nothing drifts. It carries no MUs — that is the difference to a
 * `TransportSurface`, whose print scrolls with the drive SPEED and which transports.
 *
 * Loaded on demand (plugins 9): this module is imported only by the feature body
 * `src/features/drive-texture-scrolling.body.ts` (and the embed's lazy core list).
 * Schema and bake capabilities (`keep`, `scrollsTextures`) are registered EAGERLY in
 * rv-scene-loader.ts, so the bake of the main model and of every placement knows the
 * role before this module exists; this module registers only the factory.
 *
 * Ownership (R1-8): the component owns its material and map clones and its still-face
 * geometries (`prepareScrollTargets` in owned mode); the original materials, maps and
 * geometries are never written and are put back on {@link dispose} and before every
 * re-configuration — which is what makes {@link reapplyConfig} idempotent.
 */

import type { Object3D, Texture } from 'three';
import type { ComponentContext, ComponentSchema, RVComponent } from './rv-component-registry';
import { loadSchemaFromSpec, registerComponent, removeComponentInstance } from './rv-component-registry';
import { NodeRegistry, type StoredReferenceLike } from './rv-node-registry';
import {
  prepareScrollTargets, setMapOffsets,
  type ScrollTargets, type StaticFaceAxisName, type TextureScrollManager, type TextureScroller,
} from './rv-texture-scroll';
import { clearProblem, reportProblem, TEXTURE_SCROLL_CHUNK_SKIPPED_CODE, TEXTURE_SCROLL_NO_DRIVE_CODE } from '../hmi/problems-store';

/** The extras key / registry type of the component. */
export const DRIVE_TEXTURE_SCROLLING_TYPE = 'DriveTextureScrolling';

/** A plain {x, y} value pair (schema type `Vector2`). */
export interface Vec2 { x: number; y: number }

/** What the component reads of its drive — the position in drive units (mm or degrees). */
interface PositionSource { readonly currentPosition: number }

const MIN_ZOOM = 0.001;
const NO_MAPS: Texture[] = [];

function finiteOr(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function vec2Or(value: unknown, fallback: Vec2): Vec2 {
  const v = value as Partial<Vec2> | null | undefined;
  return { x: finiteOr(v?.x, fallback.x), y: finiteOr(v?.y, fallback.y) };
}

/** A resolved drive (anything with a numeric `currentPosition`), never a raw reference record. */
function asPositionSource(value: unknown): PositionSource | null {
  if (!value || typeof value !== 'object') return null;
  if ((value as { type?: unknown }).type === 'ComponentReference') return null;
  return typeof (value as { currentPosition?: unknown }).currentPosition === 'number'
    ? value as PositionSource : null;
}

/**
 * Scrolls the colour maps of the meshes below its node with the position of a drive.
 *
 * Purely visual: a film web, a foil roll or a printed belt runs with its machine
 * without carrying parts. The offset is absolute (authored offset + correction +
 * drive position × scroll speed, wrapped); a stopped drive stops the print and a
 * reset returns it together with the drive.
 */
export class RVDriveTextureScrolling implements RVComponent, TextureScroller {
  static readonly schema: ComponentSchema = loadSchemaFromSpec(DRIVE_TEXTURE_SCROLLING_TYPE);

  readonly node: Object3D;
  isOwner = true;

  // ── Schema fields (names as the Unity export writes them) ──
  /** ComponentReference → the resolved drive after `resolveComponentRefs`, null when unresolved. */
  drive: unknown = null;
  /** UV tiling factor, multiplied onto the authored repeat. */
  zoom: Vec2 = { x: 1, y: 1 };
  /** UV base offset, added to the authored offset. */
  correction: Vec2 = { x: 0, y: 0 };
  /** U offset per drive unit (mm or degree). */
  scrollSpeedX = 0;
  /** V offset per drive unit (mm or degree). */
  scrollSpeedY = 0;
  /** Web-only: faces parallel to this local axis keep a still print. */
  StaticFaceAxis: StaticFaceAxisName = 'None';
  /** Web-only: only slots with exactly this material name scroll ('' = all). */
  ScrollMaterialName = '';

  /** The rv_extras key this instance was built from (`DriveTextureScrolling` or a `_N` dedup key). */
  extrasKey = DRIVE_TEXTURE_SCROLLING_TYPE;
  /** How often a drive was bound (diagnostics + tests: a late reference activates exactly once). */
  activations = 0;

  private _ctx: ComponentContext | null = null;
  private _targets: ScrollTargets | null = null;
  private _maps: Texture[] = NO_MAPS;
  private _source: PositionSource | null = null;
  private _manager: TextureScrollManager | null = null;
  private _sx = 0;
  private _sy = 0;
  private _lastPos = Number.NaN;

  constructor(node: Object3D) {
    this.node = node;
  }

  /** The drive the print follows, or null while inert. */
  get boundDrive(): PositionSource | null { return this._source; }
  /** The scrolled map clones this component owns (read-only view). */
  get maps(): readonly Texture[] { return this._maps; }
  /** True while a drive is bound and at least one map scrolls. */
  get active(): boolean { return this._source !== null && this._maps.length > 0; }

  private get _problemId(): string { return `${TEXTURE_SCROLL_NO_DRIVE_CODE}:${NodeRegistry.computeNodePath(this.node)}`; }
  private get _chunkProblemId(): string { return `${TEXTURE_SCROLL_CHUNK_SKIPPED_CODE}:${NodeRegistry.computeNodePath(this.node)}`; }

  init(ctx: ComponentContext): void {
    this._ctx = ctx;
    // The asset editor saves the tree it sees: a material or geometry clone made here
    // would be written into the document (plan-733 R4). Authoring stays untouched.
    if (ctx.authoring) return;
    this._configure();
  }

  //! Re-applies the offset once the scene is complete (a drive initialised after this component).
  onSceneReady(ctx: ComponentContext): void {
    if (!this._ctx) this._ctx = ctx;
    this.reset();
  }

  /**
   * Re-derives everything from the current fields: originals back, clones freed, then
   * prepared again from the untouched originals (never multiplying the tiling or adding
   * the correction twice). Called after an inspector / MCP edit, undo / redo and when a
   * pending drive reference resolves late (node-identity 8).
   */
  reapplyConfig(_field?: string): void {
    if (!this._ctx || this._ctx.authoring) return;
    this._configure();
  }

  //! Applies a live inspector / MCP write of a config field and re-configures. Returns false for unknown fields.
  setLiveField(field: string, value: unknown): boolean {
    switch (field) {
      case 'zoom': this.zoom = vec2Or(value, this.zoom); break;
      case 'correction': this.correction = vec2Or(value, this.correction); break;
      case 'scrollSpeedX': this.scrollSpeedX = finiteOr(value, this.scrollSpeedX); break;
      case 'scrollSpeedY': this.scrollSpeedY = finiteOr(value, this.scrollSpeedY); break;
      case 'StaticFaceAxis': this.StaticFaceAxis = value as StaticFaceAxisName; break;
      case 'ScrollMaterialName': this.ScrollMaterialName = String(value ?? ''); break;
      default: return false;
    }
    this.reapplyConfig(field);
    return true;
  }

  /**
   * IMPLEMENTS TextureScroller::update — set the maps to the CURRENT drive position.
   * One float comparison when the drive has not moved; allocation-free.
   */
  update(): boolean {
    const source = this._source;
    if (!source || this._maps.length === 0) return false;
    const pos = source.currentPosition;
    if (pos === this._lastPos) return false;
    this._lastPos = pos;
    // pos·s in double, reduced to [0, 1) before it meets the base: no precision loss
    // after a long run.
    const u = pos * this._sx;
    const v = pos * this._sy;
    setMapOffsets(this._maps, u - Math.floor(u), v - Math.floor(v));
    return true;
  }

  /** IMPLEMENTS TextureScroller::reset — the offset of the (already reset) drive position. */
  reset(): void {
    this._lastPos = Number.NaN;
    this.update();
  }

  /** IMPLEMENTS TextureScroller::dispose — originals back, clones freed, out of the tick list. */
  dispose(): void {
    this._release();
    clearProblem(this._problemId);
    clearProblem(this._chunkProblemId);
    removeComponentInstance(this.node, this);
    this._ctx = null;
  }

  // ── private ──

  private _release(): void {
    this._manager?.unregister(this);
    this._manager = null;
    this._targets?.restore();
    this._targets = null;
    this._maps = NO_MAPS;
    this._source = null;
    this._lastPos = Number.NaN;
  }

  private _configure(): void {
    const ctx = this._ctx;
    if (!ctx) return;
    this._release();
    const source = asPositionSource(this.drive);
    if (!source) {
      clearProblem(this._chunkProblemId);
      this._reportNoDrive(ctx);
      return;
    }
    clearProblem(this._problemId);

    this.zoom = vec2Or(this.zoom, { x: 1, y: 1 });
    this.correction = vec2Or(this.correction, { x: 0, y: 0 });
    this._sx = finiteOr(this.scrollSpeedX, 0);
    // scrollSpeedY and correction.y are already glTF-V values here: the schema keyword
    // `unityUv: "v"` negates them once where the stored Unity value becomes a runtime value
    // (unityUvToRuntime, contract-component-model 5/6). The tiling base is added below.
    this._sy = finiteOr(this.scrollSpeedY, 0);
    let skipped = 0;
    this._targets = prepareScrollTargets(this.node, {
      own: true,
      materialName: typeof this.ScrollMaterialName === 'string' ? this.ScrollMaterialName : '',
      staticFaceAxis: this.StaticFaceAxis,
      tiling: { u: Math.max(MIN_ZOOM, this.zoom.x), v: Math.max(MIN_ZOOM, this.zoom.y) },
      offset: { u: this.correction.x, v: this.correction.y },
      flipVTiling: true,
      onChunkSkipped: () => { skipped++; },
    });
    this._maps = this._targets.maps;
    if (skipped > 0) {
      reportProblem({
        id: this._chunkProblemId,
        severity: 'info',
        code: TEXTURE_SCROLL_CHUNK_SKIPPED_CODE,
        title: `DriveTextureScrolling on "${this.node.name}" skipped merged geometry`,
        detail: `${skipped} merged mesh(es) below the node keep a still print: merged geometry is shared and is never scrolled. `
          + 'Give the textured part a material map so it stays an individual mesh.',
        nodePath: NodeRegistry.computeNodePath(this.node),
      });
    } else {
      clearProblem(this._chunkProblemId);
    }
    this._source = source;
    this.activations++;
    this._manager = ctx.textureScrollManager ?? null;
    this._manager?.register(this);
    // Correct before the first tick, also from a start position other than 0.
    this.update();
  }

  /** No resolved drive: a reference into a placement that is still loading waits
   *  silently (node-identity 8); anything else is inert with one Problems entry. */
  private _reportNoDrive(ctx: ComponentContext): void {
    const extras = (this.node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.[this.extrasKey];
    const raw = extras?.drive as StoredReferenceLike | undefined;
    if (raw && typeof raw === 'object' && typeof ctx.registry.resolveRef === 'function') {
      try {
        if (ctx.registry.resolveRef(this.node, raw).status === 'pending') {
          clearProblem(this._problemId);
          return;
        }
      } catch { /* an unreadable record is a missing drive */ }
    }
    reportProblem({
      id: this._problemId,
      severity: 'warning',
      code: TEXTURE_SCROLL_NO_DRIVE_CODE,
      title: `DriveTextureScrolling on "${this.node.name}" has no drive`,
      detail: raw
        ? 'The drive reference does not resolve. Until it names an existing Drive the print stands still.'
        : 'Set "drive" to the Drive whose position moves the print. Until then the print stands still.',
      nodePath: NodeRegistry.computeNodePath(this.node),
    });
  }
}

// Factory only: schema and capabilities are registered eagerly in rv-scene-loader.ts
// (plan-2333 R1-2), so a declaration here would be a second, competing source.
registerComponent({
  type: DRIVE_TEXTURE_SCROLLING_TYPE,
  schema: RVDriveTextureScrolling.schema,
  create: (node) => new RVDriveTextureScrolling(node),
  beforeSchema: (instance, extras) => {
    const rv = (instance.node.userData?.realvirtual ?? {}) as Record<string, unknown>;
    for (const key of Object.keys(rv)) {
      if (rv[key] === extras) { (instance as RVDriveTextureScrolling).extrasKey = key; return; }
    }
  },
});
