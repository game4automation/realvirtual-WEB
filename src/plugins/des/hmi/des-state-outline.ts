// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * des-state-outline.ts -- coloured status visuals in DES mode (prototype).
 *
 *  - Processing stations (`def.kind === 'station'` with a processing time): a
 *    node named `Screen` below the station (e.g. the tester's display) lights up
 *    in the colour of the station's DES state (same colours as the statistics);
 *    a station without a screen gets a thin frame instead. The light is an own
 *    overlay mesh over the screen, because baked static geometry ignores
 *    material changes of its source meshes.
 *  - Parts (MU): a translucent box with an edge frame, blue while the part is
 *    tested in a station, then the colour of its quality grade (`mu.prop.quality`:
 *    OK green, RETEST orange, NOK red). Ungraded parts outside a station get none.
 * Overlays never pick or cast shadows; refreshed at 4 Hz from the DES-HMI
 * plugin's `onRender`. Outside DES mode everything is removed.
 */

import {
  Box3, BoxGeometry, Color, EdgesGeometry, Group, LineBasicMaterial, LineSegments,
  CanvasTexture, Mesh, MeshBasicMaterial, Raycaster, SRGBColorSpace, Vector2, Vector3, type Object3D,
} from 'three';
import type { RVViewer } from '../../../core/rv-viewer';
import { getActiveDesRunner } from './des-active-runner';
import { getDesStatsGizmos } from './des-stats-gizmos';
import { desStateColor, desStateLabel } from './des-stat-colors';
import { QUALITY_COLOR, tintMuVisual } from '../material-flow/quality-tracking';

const REFRESH_MS = 250;

const UNIT_BOX = new BoxGeometry(1, 1, 1);
const UNIT_EDGES = new EdgesGeometry(UNIT_BOX);
const _size = new Vector3();
const _center = new Vector3();

interface Overlay {
  group: Group; fill: Mesh; edges: LineSegments | null; box: Box3; static: boolean;
  /** Screen overlays: the canvas the station name + state are drawn on. */
  canvas?: HTMLCanvasElement; texture?: CanvasTexture; drawn?: string;
}

interface CompLike {
  prop?: Record<string, unknown>;
  node: Object3D;
  currentStateName?: string;
  mus?: Array<{ id: number; visual?: { node?: Object3D } | null; prop?: Record<string, unknown> }>;
}

/**
 * World box of a primitive node from its authored size (Length = X, Height = Y,
 * Width = Z, pivot BottomCenter or Center) - baked static geometry leaves the
 * source mesh without vertices, so `setFromObject` would return an empty box.
 */
function primitiveBox(node: Object3D, out: Box3): boolean {
  out.setFromObject(node);
  if (!out.isEmpty()) return true;
  const p = (node.userData?.realvirtual as Record<string, Record<string, unknown>> | undefined)?.Primitive;
  if (!p) return false;
  const L = Number(p.Length ?? 0) / 1000, W = Number(p.Width ?? 0) / 1000, H = Number(p.Height ?? 0) / 1000;
  if (!(L > 0 && W > 0 && H > 0)) return false;
  node.updateWorldMatrix(true, false);
  node.getWorldPosition(_center);
  const yBase = p.Pivot === 'Center' ? _center.y - H / 2 : _center.y;
  out.min.set(_center.x - L / 2, yBase, _center.z - W / 2);
  out.max.set(_center.x + L / 2, yBase + H, _center.z + W / 2);
  return true;
}

function findByName(root: Object3D, name: string): Object3D | null {
  let hit: Object3D | null = null;
  root.traverse((o) => { if (!hit && o.name === name) hit = o; });
  return hit;
}

class DesStateOverlays {
  private items = new Map<string, Overlay>();
  private last = 0;
  private readonly color = new Color();

  constructor(private readonly viewer: RVViewer) {}

  private overlay(key: string, kind: 'screen' | 'part' | 'frame' | 'top', isStatic: boolean): Overlay {
    let o = this.items.get(key);
    if (o) return o;
    const group = new Group();
    group.name = '_rvDesStatus';
    group.userData._rvOverlay = true;
    const opacity = kind === 'part' ? 0.22 : kind === 'top' ? 0.45 : 0.0;
    const fillMat = kind === 'screen'
      ? new MeshBasicMaterial({ color: 0xffffff, toneMapped: false })
      : new MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity, depthWrite: false });
    let canvas: HTMLCanvasElement | undefined, texture: CanvasTexture | undefined;
    if (kind === 'screen' && typeof document !== 'undefined') {
      canvas = document.createElement('canvas'); canvas.width = 512; canvas.height = 320;
      texture = new CanvasTexture(canvas); texture.colorSpace = SRGBColorSpace;
      fillMat.map = texture;
    }
    const fill = new Mesh(UNIT_BOX, fillMat);
    fill.raycast = () => {};
    fill.castShadow = false; fill.receiveShadow = false;
    group.add(fill);
    let edges: LineSegments | null = null;
    if (kind === 'part' || kind === 'frame') {
      edges = new LineSegments(UNIT_EDGES, new LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.9 }));
      edges.raycast = () => {};
      group.add(edges);
    }
    group.renderOrder = 10;
    this.viewer.scene.add(group);
    o = { group, fill, edges, box: new Box3(), static: isStatic, canvas, texture };
    this.items.set(key, o);
    return o;
  }

  private place(o: Overlay): void {
    o.box.getSize(_size); o.box.getCenter(_center);
    o.group.position.copy(_center);
    o.group.scale.set(Math.max(_size.x, 1e-3), Math.max(_size.y, 1e-3), Math.max(_size.z, 1e-3));
  }

  /** Screen: station name and state on the state colour (redrawn on change only). */
  private drawScreen(o: Overlay, name: string, state: string, css: string): void {
    const key = name + '|' + state + '|' + css;
    if (!o.canvas || !o.texture || o.drawn === key) return;
    o.drawn = key;
    const g = o.canvas.getContext('2d');
    if (!g) return;
    const W = o.canvas.width, H = o.canvas.height;
    g.fillStyle = css; g.fillRect(0, 0, W, H);
    g.fillStyle = 'rgba(0,0,0,0.28)'; g.fillRect(0, H * 0.62, W, H * 0.38);
    g.fillStyle = '#ffffff'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.font = '600 92px Inter, Segoe UI, Arial, sans-serif';
    g.fillText(name, W / 2, H * 0.32, W - 24);
    g.font = '500 64px Inter, Segoe UI, Arial, sans-serif';
    g.fillText(state, W / 2, H * 0.81, W - 24);
    o.texture.needsUpdate = true;
  }

  private paint(o: Overlay, c: Color): void {
    if (o.canvas) return;   // a screen shows its colour through the drawn texture
    (o.fill.material as MeshBasicMaterial).color.copy(c);
    if (o.edges) (o.edges.material as LineBasicMaterial).color.copy(c);
  }

  update(): void {
    const now = performance.now();
    if (now - this.last < REFRESH_MS) return;
    this.last = now;
    const runner = getActiveDesRunner(this.viewer);
    const seen = new Set<string>();
    if (runner) {
      for (const inst of runner.instances()) {
        const c = inst.adapter as unknown as CompLike;
        const pt = Number(c.prop?.ProcessingTime ?? (inst.def.type === 'Station' ? 5 : 0));
        const isStation = inst.def.kind === 'station' && pt > 0;
        if (isStation) {
          const stateName = c.currentStateName ?? 'Empty';
          const css = desStateColor(stateName) ?? '#8b949e';
          this.color.set(css);
          const screen = findByName(c.node, 'Screen');
          const top = findByName(c.node, 'Top');
          const key = 'c:' + c.node.uuid;
          const o = this.overlay(key, screen ? 'screen' : 'frame', true);
          if (o.box.isEmpty()) {
            if (screen) { if (primitiveBox(screen, o.box)) o.box.expandByScalar(0.003); }
            else o.box.setFromObject(c.node).expandByScalar(0.03);
            if (!o.box.isEmpty()) this.place(o);
          }
          this.paint(o, this.color);
          const label = (c as unknown as { displayName?: string }).displayName ?? c.node.name;
          this.drawScreen(o, label, desStateLabel(stateName), css);
          o.group.visible = true;
          seen.add(key);
          if (top) {
            // The table top glows in the state colour: a thin translucent slab on it.
            const tk = 't:' + c.node.uuid;
            const t = this.overlay(tk, 'top', true);
            if (t.box.isEmpty() && primitiveBox(top, t.box)) {
              t.box.min.y = t.box.max.y; t.box.max.y += 0.006;
              t.box.expandByScalar(0.004);
              this.place(t);
            }
            this.paint(t, this.color);
            t.group.visible = true;
            seen.add(tk);
          }
        }
        // Parts: the carrier tray carries the quality grade (white = untested).
        for (const mu of c.mus ?? []) {
          const grade = mu.prop?.quality as keyof typeof QUALITY_COLOR | undefined;
          if (!mu.visual || !grade || QUALITY_COLOR[grade] === undefined) continue;
          if ((mu.visual as { _rvTint?: string })._rvTint === grade) continue;
          tintMuVisual(mu.visual, grade);
          (mu.visual as { _rvTint?: string })._rvTint = grade;
        }
      }
    }
    for (const [key, o] of this.items) {
      if (seen.has(key)) continue;
      if (o.static && runner) { o.group.visible = false; continue; }
      this.drop(key, o);
    }
  }

  private drop(key: string, o: Overlay): void {
    o.group.removeFromParent();
    (o.fill.material as MeshBasicMaterial).dispose();
    o.texture?.dispose();
    if (o.edges) (o.edges.material as LineBasicMaterial).dispose();
    this.items.delete(key);
  }

  dispose(): void {
    for (const [key, o] of [...this.items]) this.drop(key, o);
  }
}

const _byViewer = new WeakMap<RVViewer, DesStateOverlays>();

let _lastFrame = 0;

const _hoverInstalled = new WeakSet<RVViewer>();

/**
 * Hovering a station (or a part sitting in one) shows that component's stats
 * badge - the same transient badge the statistics chart shows on bar hover.
 */
function installHoverBadges(viewer: RVViewer): void {
  const el = (viewer as { renderer?: { domElement?: HTMLElement } }).renderer?.domElement;
  if (!el || _hoverInstalled.has(viewer)) return;   // headless / test viewers have no canvas
  _hoverInstalled.add(viewer);
  let current: string | null = null;
  let lastMove = 0;
  const raycaster = new Raycaster();
  const ndc = new Vector2();
  const hit = new Vector3();
  const stationBoxes = new Map<Object3D, Box3>();
  const muBox = new Box3();
  const show = (path: string | null): void => {
    if (path === current) return;
    current = path;
    getDesStatsGizmos(viewer).setTransient(path);
  };
  // Placed tables are baked static geometry and never reach the viewer's hover,
  // so the pointer ray is tested against each station's own box (table top up to
  // the tester) and each part's box; the nearest hit shows its station badge.
  el.addEventListener('pointerleave', () => show(null));
  el.addEventListener('pointermove', (ev: PointerEvent) => {
    const t = performance.now();
    if (t - lastMove < 60) return;
    lastMove = t;
    const runner = getActiveDesRunner(viewer);
    if (!runner) { show(null); return; }
    const r = el.getBoundingClientRect();
    ndc.set(((ev.clientX - r.left) / r.width) * 2 - 1, -((ev.clientY - r.top) / r.height) * 2 + 1);
    raycaster.setFromCamera(ndc, viewer.camera);
    let best = Infinity, path: string | null = null;
    const consider = (box: Box3, p: string): void => {
      if (!raycaster.ray.intersectBox(box, hit)) return;
      const d = hit.distanceTo(raycaster.ray.origin);
      if (d < best) { best = d; path = p; }
    };
    for (const inst of runner.instances()) {
      if (inst.def.kind !== 'station') continue;
      const a = inst.adapter as unknown as { node?: Object3D; path: string };
      if (!a.node) continue;
      let box = stationBoxes.get(a.node);
      if (!box) {
        box = new Box3();
        const top = findByName(a.node, 'Top');
        if (!top || !primitiveBox(top, box)) { box.setFromObject(a.node); }
        box.max.y += 0.5;   // up to the tester and the part on the table
        stationBoxes.set(a.node, box);
      }
      if (!box.isEmpty()) consider(box, a.path);
    }
    const m = (runner as unknown as { manager: { muCount: number; getMU(i: number): { retired?: boolean; visual?: { node?: Object3D } | null; currentComponent?: { path?: string } | null } | null } }).manager;
    for (let i = 0; i < m.muCount; i++) {
      const mu = m.getMU(i);
      const vn = mu && !mu.retired ? mu.visual?.node : null;
      if (!vn || !mu?.currentComponent?.path) continue;
      muBox.setFromObject(vn);
      if (!muBox.isEmpty()) consider(muBox, mu.currentComponent.path);
    }
    show(path);
  });
}

/** Per frame from the DES-HMI plugin (status overlays throttled inside). */
export function updateDesStateOutlines(viewer: RVViewer): void {
  // Parts handed over in zero time (distributor -> tester -> collector) glide to
  // their new rest point every frame: about 90 % of the way in 0.4 s.
  const runner = getActiveDesRunner(viewer) as unknown as { glideRestingVisuals?: (dt: number) => void } | null;
  const t = performance.now();
  const dt = _lastFrame ? Math.min(0.2, (t - _lastFrame) / 1000) : 0.016;
  _lastFrame = t;
  runner?.glideRestingVisuals?.(dt);
  installHoverBadges(viewer);
  let o = _byViewer.get(viewer);
  if (!o) { o = new DesStateOverlays(viewer); _byViewer.set(viewer, o); }
  o.update();
}

export function disposeDesStateOutlines(viewer: RVViewer): void {
  _byViewer.get(viewer)?.dispose();
  _byViewer.delete(viewer);
}
