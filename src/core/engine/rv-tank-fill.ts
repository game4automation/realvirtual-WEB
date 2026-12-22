// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * TankFillManager — 3D fill-level overlay + surface line for tanks.
 *
 * Per tank, two meshes sharing the same geometry (no cloning):
 * 1. Fill overlay — MeshBasicMaterial, one clip plane (above fillY), polygonOffset
 * 2. Surface line — MeshBasicMaterial, two clip planes (thin band at fillY), depthTest:false
 *
 * QUICKFIX demo 2026-12-18 (plan-2841 replaces this): opt-ins on ResourceTank, all default off so a
 * model without them behaves exactly like 6.11.3 —
 *   - `vesselOpacity` < 1: translucent hull (own material clones, restored on removal);
 *   - `fillDataPath` on a tank of an MU template: every spawned copy gets its own overlay, carried by
 *     the vessel mesh, and shows the number at that MU data path (same unit as `amount`); without a
 *     valid value it keeps the template amount. The innermost MU owns a tank (nested loads), one entry
 *     per vessel. The MU lifecycle hook is installed only when a tank sets `fillDataPath`.
 *   - the product presets `cola` / `syrup` apply only to a tank with one of these opt-ins.
 * Documented limits for 6.11.4: placements loaded later are not registered and static clip bounds do
 * not follow a moved placement (M-02); a self-template Source hull keeps its hidden source material
 * (M-06); an uber-baked hull ignores vesselOpacity; material clipping does not work under
 * WebGPURenderer (H5; the app defaults to WebGL).
 */

import {
  Object3D,
  Mesh,
  MeshBasicMaterial,
  Plane,
  Vector3,
  Box3,
  FrontSide,
  type Material,
} from 'three';
import { ISOLATE_FOCUS_LAYER } from './rv-group-registry';
import { traverseMeshes } from './rv-traverse-utils';
import { installMuLifecycleHooks, uninstallMuLifecycleHooks, type LogicalMU, type MuLifecycleHooks } from './rv-mu-lifecycle-hooks';
import { getMUDataDocumentAccess } from './rv-mu-data-doc-access';
import { cloneTemplateOf } from './rv-runtime-clone';

// ─── Config ─────────────────────────────────────────────────────────────

const LIQUID_COLORS: Record<string, { fill: number; line: number; opacity: number }> = {
  water:    { fill: 0x2266cc, line: 0x66ccff, opacity: 0.45 },
  oil:      { fill: 0x8B6914, line: 0xC09030, opacity: 0.5 },
  chemical: { fill: 0x228B22, line: 0x44DD44, opacity: 0.4 },
};
/** QUICKFIX demo 2026-12-18: product presets used only by opted-in tanks and pipes (old models stay as they were). */
const QUICKFIX_LIQUID_COLORS: Record<string, { fill: number; line: number; opacity: number }> = {
  cola:     { fill: 0x3b1a0a, line: 0x8a4b20, opacity: 0.85 },
  syrup:    { fill: 0x3b1a0a, line: 0x8a4b20, opacity: 0.85 },
};
const DEFAULT_LIQUID = { fill: 0x2266cc, line: 0x66ccff, opacity: 0.45 };

/** Surface line band as fraction of vessel height. */
const LINE_FRACTION = 0.02;

/** QUICKFIX demo 2026-12-18: marks this manager's own overlays (fill + line) with the tank node uuid, unlike the shared `_tankFillViz`. */
const OWN_OVERLAY_KEY = '_tankFillOverlayOf';

// ─── Types ──────────────────────────────────────────────────────────────

interface TankFillEntry {
  node: Object3D;
  overlay: Mesh;
  line: Mesh;
  /** Clips above fillY (fill overlay). */
  clipAbove: Plane;
  /** Clips below fillY (surface line bottom). */
  clipBelow: Plane;
  /** Clips above fillY + band (surface line top). */
  clipTop: Plane;
  bboxMinY: number;
  bboxMaxY: number;
  bandSize: number;
  lastFraction: number;
  /** QUICKFIX: the vessel mesh the overlays copy. */
  vessel: Mesh;
  /** QUICKFIX: vessel geometry bounds in vessel-local space (world Y bounds of moving copies follow from it). */
  localBox: Box3 | null;
  /** QUICKFIX: engine id of the MU whose data drives this entry; -1 = none. */
  muId: number;
  /** QUICKFIX: MU data path of the tank's opt-in `fillDataPath` ('' = off). */
  fillPath: string;
  /** QUICKFIX: entry made for a spawned copy, removed on consume/reset. */
  owned: boolean;
  /** QUICKFIX: hull material before vesselOpacity, and the clones this manager made (only those are disposed). */
  hullOriginal: Material | Material[] | null;
  hullOwned: Material[];
}

interface TankData { capacity: number; amount: number; resourceName?: string; vesselOpacity?: number; fillDataPath?: string }

// ─── Helpers ────────────────────────────────────────────────────────────

function findVesselMesh(tankNode: Object3D): Mesh | null {
  let best: Mesh | null = null;
  let bestVolume = 0;
  const tmpBox = new Box3();
  const tmpSize = new Vector3();

  traverseMeshes(tankNode, (mesh) => {
    if (mesh.userData._tankFillViz) return;
    if (!mesh.geometry?.attributes?.position) return;

    tmpBox.setFromObject(mesh);
    tmpBox.getSize(tmpSize);
    const vol = tmpSize.x * tmpSize.y * tmpSize.z;
    if (vol > bestVolume) {
      bestVolume = vol;
      best = mesh;
    }
  });

  return best;
}

function getLiquidPreset(resourceName: string, quickfixPresets = false) {
  const key = resourceName.toLowerCase().trim();
  return LIQUID_COLORS[key] ?? (quickfixPresets ? QUICKFIX_LIQUID_COLORS[key] : undefined) ?? DEFAULT_LIQUID;
}

/** QUICKFIX demo 2026-12-18: product colour for pipe flow rings (callers: opt-in ringColorFromResource only), null for an unknown product. */
export function getLiquidRingColor(resourceName: string | undefined): number | null {
  const key = (resourceName ?? '').toLowerCase().trim();
  return (LIQUID_COLORS[key] ?? QUICKFIX_LIQUID_COLORS[key])?.line ?? null;
}

/** QUICKFIX: the tank uses one of the quickfix opt-ins (then the quickfix product presets apply too). */
function tankOptedIn(rv: TankData | undefined): boolean {
  const o = rv?.vesselOpacity;
  return (typeof o === 'number' && Number.isFinite(o) && o < 1) || fillPathOf(rv) !== '';
}

/** QUICKFIX: the authored MU root a node belongs to (a template or preplaced node carrying MU extras, or a clone of one). */
function isMuRootNode(node: Object3D): boolean {
  const rv = (node.userData.realvirtual ?? cloneTemplateOf(node)?.userData.realvirtual) as Record<string, unknown> | undefined;
  return !!rv && 'MU' in rv;
}

function fillPathOf(rv: TankData | undefined): string {
  return typeof rv?.fillDataPath === 'string' ? rv.fillDataPath.trim() : '';
}

const _corner = new Vector3();
const _yr = { min: 0, max: 0 };

/** World Y range of a local box under `obj` from its current matrixWorld (8 corners, no allocation). */
function worldYRange(box: Box3, obj: Object3D, out: { min: number; max: number }): void {
  obj.updateWorldMatrix(true, false); // QUICKFIX (M-02): lifted, tilted or gripped vessels before the next render
  let min = Infinity, max = -Infinity;
  for (let i = 0; i < 8; i++) {
    _corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z)
      .applyMatrix4(obj.matrixWorld);
    if (_corner.y < min) min = _corner.y;
    if (_corner.y > max) max = _corner.y;
  }
  out.min = min; out.max = max;
}

// ─── TankFillManager ────────────────────────────────────────────────────

export class TankFillManager {
  readonly entries: TankFillEntry[] = [];

  /** QUICKFIX: MU lifecycle binding for the opt-in `fillDataPath`. */
  private _muScope: object | null = null;
  private _muDataHost: { getPlugin(id: string): unknown } | null = null;
  private readonly _muHooks: MuLifecycleHooks = {
    onLogicalSpawn: (mu, template) => this._spawnMu(mu, template),
    onLogicalConsume: (mu) => this._consumeMu(mu.id),
    onSimReset: () => this._resetMus(),
  };

  constructor(tankNodes: Object3D[], renderer: { localClippingEnabled?: boolean }) {
    if ('localClippingEnabled' in renderer) {
      renderer.localClippingEnabled = true;
    }

    for (const node of tankNodes) {
      this._createFill(node);
    }

    if (this.entries.length > 0) {
      console.log(`[TankFill] Created fill overlay for ${this.entries.length} tanks`);
    }
  }

  /**
   * QUICKFIX demo 2026-12-18: bind the MU lifecycle. Acts only for templates with a tank that set
   * `fillDataPath`; every other spawn is left exactly as before.
   */
  attachMuLifecycle(scope: object | null | undefined, muDataHost: { getPlugin(id: string): unknown }): void {
    if (!scope || this._muScope) return;
    if (!this.entries.some((e) => e.fillPath)) return; // no tank opted in: no listener, spawns untouched
    this._muScope = scope;
    this._muDataHost = muDataHost;
    installMuLifecycleHooks(scope, this._muHooks);
  }

  /** MU data value at `path`, or undefined (feature off, unknown MU/path, not a finite number). Never throws per tick. */
  private _readMuFill(muId: number, path: string): number | undefined {
    const handle = this._muDataHost ? getMUDataDocumentAccess(this._muDataHost) : null;
    if (!handle) return undefined;
    try {
      const v = handle.store.get(muId, path);
      return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
    } catch {
      return undefined;
    }
  }

  private _spawnMu(mu: LogicalMU, template: Object3D): void {
    if (mu.isInstanced) return; // templates with fillDataPath are forced onto the clone path (rv-mu needsOwnNode)
    this._consumeMu(mu.id);
    if (template === mu.node) {
      // Preplaced MU: its own opted-in entries (innermost MU only) show its data; amount is never written.
      for (const e of this.entries) {
        if (!e.fillPath || e.owned) continue;
        for (let n: Object3D | null = e.node; n; n = n.parent) {
          if (n === mu.node) { e.muId = mu.id; e.lastFraction = -1; break; }
          if (isMuRootNode(n)) break; // a nested MU owns this tank
        }
      }
      return;
    }
    // Opted-in template tanks of THIS MU, found through the clone pairing; the walk stops at nested MU
    // roots (a palette never owns the bottles' tanks — the bottle spawn does).
    const pairs: Array<{ copy: Object3D; tpl: Object3D; rv: TankData }> = [];
    const walk = (copy: Object3D): void => {
      if (copy !== mu.node && isMuRootNode(copy)) return;
      const tpl = cloneTemplateOf(copy);
      const rv = tpl?.userData._rvTank as TankData | undefined;
      if (tpl && rv && fillPathOf(rv)) pairs.push({ copy, tpl, rv });
      for (const c of copy.children) walk(c);
    };
    walk(mu.node);
    if (pairs.length === 0) return;
    // The clone copied the template's own overlays of these tanks (shared materials): drop only those.
    const owners = new Set(pairs.map((p) => p.tpl.uuid));
    const copied: Object3D[] = [];
    mu.node.traverse((n) => { if (owners.has(n.userData[OWN_OVERLAY_KEY] as string)) copied.push(n); });
    for (const n of copied) n.parent?.remove(n);
    for (const { copy, rv } of pairs) {
      // At most one entry per vessel copy.
      for (let i = this.entries.length - 1; i >= 0; i--) {
        if (this.entries[i].node === copy && this.entries[i].owned) { this._removeEntry(this.entries[i]); this.entries.splice(i, 1); }
      }
      copy.userData._rvTank = { ...rv }; // the template amount stays (no fill yet = template look)
      this._createFill(copy, mu.id, true);
    }
  }

  private _consumeMu(muId: number): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (e.muId !== muId) continue;
      if (e.owned) { this._removeEntry(e); this.entries.splice(i, 1); }
      else { e.muId = -1; e.lastFraction = -1; }
    }
  }

  private _resetMus(): void {
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i];
      if (e.owned) { this._removeEntry(e); this.entries.splice(i, 1); }
      else if (e.muId >= 0) { e.muId = -1; e.lastFraction = -1; }
    }
  }

  private _removeEntry(entry: TankFillEntry): void {
    for (const m of [entry.overlay, entry.line]) {
      m.parent?.remove(m);
      (m.material as Material).dispose();
    }
    if (entry.hullOriginal) {
      // Restore slot by slot only where our clone is still assigned; dispose only our clones.
      const cur = entry.vessel.material;
      const orig = entry.hullOriginal;
      if (Array.isArray(cur)) {
        entry.vessel.material = cur.map((m, i) => (entry.hullOwned.includes(m) ? (Array.isArray(orig) ? orig[i] ?? m : orig) : m));
      } else if (entry.hullOwned.includes(cur)) {
        entry.vessel.material = Array.isArray(orig) ? orig[0] : orig;
      }
      for (const m of entry.hullOwned) m.dispose();
      entry.hullOriginal = null;
      entry.hullOwned = [];
    }
  }

  update(): boolean {
    let dirty = false;
    for (const entry of this.entries) {
      const rv = entry.node.userData._rvTank as TankData | undefined;
      if (!rv) continue;

      let amount = rv.amount;
      if (entry.muId >= 0) {
        // QUICKFIX: per-copy value from MU data (a separate display value; amount is not written).
        const fill = this._readMuFill(entry.muId, entry.fillPath);
        if (fill !== undefined) amount = fill;
        if (entry.localBox) {
          worldYRange(entry.localBox, entry.vessel, _yr);
          if (Math.abs(_yr.min - entry.bboxMinY) > 1e-5 || Math.abs(_yr.max - entry.bboxMaxY) > 1e-5) {
            entry.bboxMinY = _yr.min;
            entry.bboxMaxY = _yr.max;
            entry.bandSize = (_yr.max - _yr.min) * LINE_FRACTION;
            entry.lastFraction = -1;
          }
        }
      }

      const fraction = rv.capacity > 0
        ? Math.max(0, Math.min(1, amount / rv.capacity))
        : 0;

      if (Math.abs(fraction - entry.lastFraction) < 0.0005) continue;
      entry.lastFraction = fraction;
      dirty = true;

      const fillY = entry.bboxMinY + fraction * (entry.bboxMaxY - entry.bboxMinY);
      const visible = fraction > 0.001;
      const full = fraction >= 0.99;

      // Fill overlay: when full, disable clipping entirely (no edge = no z-fight)
      const overlayMat = entry.overlay.material as MeshBasicMaterial;
      if (full) {
        overlayMat.clippingPlanes = [];
      } else {
        entry.clipAbove.constant = fillY;
        overlayMat.clippingPlanes = [entry.clipAbove];
      }
      entry.overlay.visible = visible;

      // Surface line: hide when full
      entry.clipBelow.constant = -fillY;
      entry.clipTop.constant = fillY + entry.bandSize;
      entry.line.visible = visible && !full;
    }
    return dirty;
  }

  dispose(): void {
    if (this._muScope) uninstallMuLifecycleHooks(this._muScope, this._muHooks);
    this._muScope = null;
    this._muDataHost = null;
    for (const entry of this.entries) this._removeEntry(entry);
    this.entries.length = 0;
  }

  /**
   * Override a tank's fill + surface-line colors (e.g. to match a custom
   * fluid palette owned by ProcessIndustryPlugin). No-op when the tank has
   * no fill overlay yet.
   */
  setFillColor(tankNode: Object3D, fillColor: number, lineColor: number): void {
    const entry = this.entries.find((e) => e.node === tankNode);
    if (!entry) return;
    (entry.overlay.material as MeshBasicMaterial).color.setHex(fillColor);
    (entry.line.material as MeshBasicMaterial).color.setHex(lineColor);
  }

  /** Restore every fill + surface-line overlay to the built-in preset color
   *  derived from the tank's current resourceName (or the default preset). */
  resetAllFillColors(): void {
    for (const entry of this.entries) {
      const rv = entry.node.userData._rvTank as TankData | undefined;
      const preset = getLiquidPreset(rv?.resourceName ?? '', tankOptedIn(rv));
      (entry.overlay.material as MeshBasicMaterial).color.setHex(preset.fill);
      (entry.line.material as MeshBasicMaterial).color.setHex(preset.line);
    }
  }

  private _createFill(tankNode: Object3D, muId = -1, owned = false): void {
    const vesselMesh = findVesselMesh(tankNode);
    if (!vesselMesh) return;

    const vesselBox = new Box3().setFromObject(vesselMesh);
    const vesselSize = new Vector3();
    vesselBox.getSize(vesselSize);
    if (vesselSize.y < 0.001) return;

    const rv = tankNode.userData._rvTank as TankData | undefined;
    const preset = getLiquidPreset(rv?.resourceName ?? '', tankOptedIn(rv));
    const fillPath = fillPathOf(rv);
    // QUICKFIX H-03/H-01/M-01: overlays of a copy or of a fillDataPath tank are children of the vessel
    // itself (identity transform): they move with it even when the vessel is an (inner) MU root, and a
    // template's overlays are copied INTO the vessel copy. Other tanks keep the 6.11.3 sibling placement.
    const carried = owned || fillPath !== '';
    const marked = owned || tankOptedIn(rv); // own-overlay marker only for opted-in tanks (old models unchanged)
    const parent = carried ? vesselMesh : (vesselMesh.parent ?? tankNode);
    const geo = vesselMesh.geometry;
    const bandSize = vesselSize.y * LINE_FRACTION;

    // QUICKFIX: vesselOpacity < 1 — translucent hull from own clones (only after validation above).
    // An uber-baked hull (shared RVUberMaterial program, private `rmPacked` attribute, see
    // rv-uber-material.ts isGeometryUberBaked) is left untouched: a plain clone of the shared material
    // breaks its draw (GL_INVALID_OPERATION). The field still opts the tank into the product presets.
    let hullOriginal: Material | Material[] | null = null;
    const hullOwned: Material[] = [];
    const opacity = rv?.vesselOpacity;
    const uberBaked = geo.getAttribute('rmPacked') !== undefined;
    if (typeof opacity === 'number' && Number.isFinite(opacity) && opacity < 1 && !uberBaked) {
      hullOriginal = vesselMesh.material;
      const make = (m: Material): Material => {
        const c = m.clone();
        c.transparent = true;
        c.opacity = Math.max(0, opacity);
        c.depthWrite = false;
        hullOwned.push(c);
        return c;
      };
      vesselMesh.material = Array.isArray(hullOriginal) ? hullOriginal.map(make) : make(hullOriginal);
    }

    // ── Clip planes ──
    const clipAbove = new Plane(new Vector3(0, -1, 0), vesselBox.min.y);
    const clipBelow = new Plane(new Vector3(0, 1, 0), -vesselBox.min.y);
    const clipTop = new Plane(new Vector3(0, -1, 0), vesselBox.min.y + bandSize);

    // ── Fill overlay ──
    const fillMat = new MeshBasicMaterial({
      color: preset.fill,
      transparent: true,
      opacity: preset.opacity,
      side: FrontSide,
      depthTest: true,
      depthWrite: false,
      clippingPlanes: [clipAbove],
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -4,
    });

    const overlay = new Mesh(geo, fillMat);
    overlay.name = `${vesselMesh.name}_fillOverlay`;
    overlay.userData._tankFillViz = true;
    if (marked) overlay.userData[OWN_OVERLAY_KEY] = tankNode.uuid;
    overlay.renderOrder = 1;
    if (!carried) {
      overlay.position.copy(vesselMesh.position);
      overlay.quaternion.copy(vesselMesh.quaternion);
      overlay.scale.copy(vesselMesh.scale);
    }
    // Make the fill visible in pass 3 of isolate mode (focus pass) — without
    // this, the overlay only carries layer 0 and would render dim in pass 1
    // and not at all in pass 3, so the fill level disappears under the dim
    // overlay when the pumping plant is isolated.
    overlay.layers.enable(ISOLATE_FOCUS_LAYER);
    parent.add(overlay);

    // ── Surface line ──
    const lineMat = new MeshBasicMaterial({
      color: preset.line,
      transparent: true,
      opacity: 0.9,
      side: FrontSide,
      depthTest: true,
      depthWrite: false,
      clippingPlanes: [clipBelow, clipTop],
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -8,
    });

    const line = new Mesh(geo, lineMat);
    line.name = `${vesselMesh.name}_fillLine`;
    line.userData._tankFillViz = true;
    if (marked) line.userData[OWN_OVERLAY_KEY] = tankNode.uuid;
    line.renderOrder = 2;
    if (!carried) {
      line.position.copy(vesselMesh.position);
      line.quaternion.copy(vesselMesh.quaternion);
      line.scale.copy(vesselMesh.scale);
    }
    // Same isolate-layer enabling as the fill overlay above.
    line.layers.enable(ISOLATE_FOCUS_LAYER);
    parent.add(line);

    overlay.visible = false;
    line.visible = false;

    // QUICKFIX: local bounds only for entries that may follow an MU (cheap world Y per tick, no Box3.setFromObject).
    let localBox: Box3 | null = null;
    if (muId >= 0 || fillPath) {
      if (!geo.boundingBox) geo.computeBoundingBox();
      localBox = geo.boundingBox ? geo.boundingBox.clone() : null;
    }

    this.entries.push({
      node: tankNode,
      overlay,
      line,
      clipAbove,
      clipBelow,
      clipTop,
      bboxMinY: vesselBox.min.y,
      bboxMaxY: vesselBox.max.y,
      bandSize,
      lastFraction: -1,
      vessel: vesselMesh,
      localBox,
      muId,
      fillPath,
      owned,
      hullOriginal,
      hullOwned,
    });
  }
}
