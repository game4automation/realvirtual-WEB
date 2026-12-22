// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Tutorial recorder — framing by object and content checks as PURE decisions.
 *
 * Three storyboard features share this module:
 *  - `camera {focus}`      -> `focusPose` computes the camera pose that frames node bounds.
 *  - `expectVisible`       -> `expectVisibleVerdict` projects node bounds into the current camera.
 *  - `expectActivity`      -> `expectActivityVerdict` counts moving units / vehicles in view.
 *
 * The page delivers raw values only (`gatherNodeBoundsRaw`, `gatherActivityRaw`, `gatherFocusRaw`
 * run inside `page.evaluate`, see `page-probes.mjs`); every verdict is computed here, so it can be
 * tested without a browser (same split as `scene-probe.mjs`).
 *
 * Why this exists (Thomas 2026-11-14): a DES clip was rendered with a camera on an empty path
 * ring and only found in review after the full render. A coordinate camera cannot know what it
 * looks at; a node-framed camera and a visibility assertion can.
 *
 * Coordinates: three.js world (metres, Y up) - the space of `camera.position` in storyboards.
 * Matrices are the 16-number column-major `Matrix4.elements` arrays of the page camera.
 */

const DEG = Math.PI / 180;
/** Near plane used for clipping box edges that reach behind the camera (metres, view space). */
const NEAR_EPS = 0.01;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * The camera pose that frames a sphere around `center`.
 *
 * `azimuth` is degrees around the vertical axis: 0 puts the camera on the +Z side of the subject
 * looking toward -Z, 90 on the +X side. `elevation` is degrees above the horizon. Either one left
 * out keeps the CURRENT view direction's value (`currentDir` = camera position minus orbit target).
 * `distance` in metres wins; without it the camera sits where the sphere just fits the narrower
 * field of view, divided by `fill` (> 1 crops the edges, < 1 leaves air).
 */
export function focusPose({ center, radius, fovDeg, aspect, distance, azimuthDeg, elevationDeg, currentDir, fill = 1 }) {
  if (!Array.isArray(center) || center.length !== 3 || !center.every(finite)) throw new Error('focusPose: center must be three finite numbers');
  if (!finite(radius) || radius < 0) throw new Error('focusPose: radius must be a finite number >= 0');
  if (!finite(fovDeg) || fovDeg <= 0 || fovDeg >= 180) throw new Error('focusPose: fovDeg must be in (0, 180)');
  if (!finite(aspect) || aspect <= 0) throw new Error('focusPose: aspect must be > 0');
  if (!finite(fill) || fill <= 0) throw new Error('focusPose: fill must be > 0');

  let az = azimuthDeg;
  let el = elevationDeg;
  if (az === undefined || el === undefined) {
    const d = Array.isArray(currentDir) && currentDir.every(finite) && Math.hypot(...currentDir) > 1e-9 ? currentDir : [1, 1, 1];
    const len = Math.hypot(...d);
    if (az === undefined) az = Math.atan2(d[0], d[2]) / DEG;
    if (el === undefined) el = Math.asin(Math.max(-1, Math.min(1, d[1] / len))) / DEG;
  }
  if (!finite(az) || !finite(el)) throw new Error('focusPose: azimuth and elevation must be finite');
  el = Math.max(-89, Math.min(89, el));

  let dist = distance;
  if (dist === undefined) {
    const vHalf = (fovDeg / 2) * DEG;
    const hHalf = Math.atan(Math.tan(vHalf) * aspect);
    // A point subject (radius 0) still needs a sane stand-off.
    dist = Math.max(0.5, Math.max(radius, 0.05) / Math.sin(Math.min(vHalf, hHalf)) / fill);
  }
  if (!finite(dist) || dist <= 0) throw new Error('focusPose: distance must be > 0');

  const a = az * DEG;
  const e = el * DEG;
  const dir = [Math.cos(e) * Math.sin(a), Math.sin(e), Math.cos(e) * Math.cos(a)];
  return {
    position: [center[0] + dir[0] * dist, center[1] + dir[1] * dist, center[2] + dir[2] * dist],
    target: [center[0], center[1], center[2]],
    distance: dist,
    azimuthDeg: az,
    elevationDeg: el,
  };
}

/** `m` (column-major 16) times the point (x, y, z, 1). */
function mulPoint(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
    m[3] * x + m[7] * y + m[11] * z + m[15],
  ];
}

const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];

/**
 * Projects a world box into the camera. Returns the screen rectangle in NDC (clipped to the
 * frustum's x/y range) and the fraction of the screen it covers. A perspective camera clips the
 * box edges against the near plane first, so a box that reaches behind the camera is still
 * judged by its visible part; a box entirely behind the camera has `inFront: false`.
 */
export function projectBox(min, max, view, proj) {
  const corners = [];
  for (let i = 0; i < 8; i++) {
    corners.push(mulPoint(view, i & 1 ? max[0] : min[0], i & 2 ? max[1] : min[1], i & 4 ? max[2] : min[2]));
  }
  const perspective = Math.abs(proj[11] + 1) < 1e-6;
  let pts = corners.map((c) => [c[0], c[1], c[2]]);
  if (perspective) {
    const inFront = (p) => p[2] < -NEAR_EPS;
    pts = corners.map((c) => [c[0], c[1], c[2]]).filter(inFront);
    for (const [i, j] of EDGES) {
      const a = corners[i];
      const b = corners[j];
      if (inFront(a) !== inFront(b)) {
        const t = (-NEAR_EPS - a[2]) / (b[2] - a[2]);
        pts.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, -NEAR_EPS]);
      }
    }
    if (pts.length === 0) return { inFront: false, fraction: 0, rect: null, overlapsView: false };
  }
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const p of pts) {
    const c = mulPoint(proj, p[0], p[1], p[2]);
    const w = perspective ? c[3] : 1;
    if (!(w > 0) && perspective) continue;
    const nx = c[0] / w;
    const ny = c[1] / w;
    x0 = Math.min(x0, nx); x1 = Math.max(x1, nx); y0 = Math.min(y0, ny); y1 = Math.max(y1, ny);
  }
  if (!finite(x0) || !finite(x1)) return { inFront: false, fraction: 0, rect: null, overlapsView: false };
  const cx0 = Math.max(-1, x0); const cx1 = Math.min(1, x1);
  const cy0 = Math.max(-1, y0); const cy1 = Math.min(1, y1);
  const overlapsView = cx1 > cx0 && cy1 > cy0;
  const rect = overlapsView ? { x0: cx0, y0: cy0, x1: cx1, y1: cy1 } : null;
  return {
    inFront: true,
    overlapsView,
    rect,
    fullFraction: Math.max(0, (x1 - x0) * (y1 - y0)) / 4,
    fraction: overlapsView ? ((cx1 - cx0) * (cy1 - cy0)) / 4 : 0,
  };
}

const pct = (f) => `${(f * 100).toFixed(1)} %`;

/**
 * `expectVisible`: every named node (or, with `require: 'any'`, at least one) must lie in the
 * current camera view, and the part of the screen they cover together must reach
 * `minScreenFraction`.
 *
 * raw = { camera: { view, proj }, items: [{ path, empty, min, max }], missing: [path] }
 * Returns { verdict: 'ok' | 'fail', reason?, perNode, unionFraction }.
 * The union is the bounding rectangle of the clipped node rectangles; occlusion by other scene
 * content is NOT judged (bounds, not pixels).
 */
export function expectVisibleVerdict(raw, { minScreenFraction = 0.05, require = 'all' } = {}) {
  const problems = [];
  for (const path of raw?.missing ?? []) problems.push(`node '${path}' does not exist in the scene`);
  const perNode = [];
  const rects = [];
  for (const item of raw?.items ?? []) {
    if (item.empty) {
      problems.push(`node '${item.path}' has no geometry bounds (an empty node - nothing to see there)`);
      perNode.push({ path: item.path, fraction: 0, visible: false, empty: true });
      continue;
    }
    const p = projectBox(item.min, item.max, raw.camera.view, raw.camera.proj);
    const visible = p.inFront && p.overlapsView;
    perNode.push({ path: item.path, fraction: p.fraction, visible, inFront: p.inFront });
    if (visible) rects.push(p.rect);
    else problems.push(`node '${item.path}' is ${p.inFront ? 'outside the camera view' : 'behind the camera'}`);
  }
  let unionFraction = 0;
  if (rects.length > 0) {
    const x0 = Math.min(...rects.map((r) => r.x0)); const x1 = Math.max(...rects.map((r) => r.x1));
    const y0 = Math.min(...rects.map((r) => r.y0)); const y1 = Math.max(...rects.map((r) => r.y1));
    unionFraction = ((x1 - x0) * (y1 - y0)) / 4;
  }
  if (perNode.length === 0 && problems.length === 0) return { verdict: 'fail', reason: 'expectVisible matched no node', perNode, unionFraction };
  // 'all': one bad node fails the check. 'any': one visible node is enough.
  const anyVisible = perNode.some((n) => n.visible);
  if (problems.length > 0 && !(require === 'any' && anyVisible)) {
    return { verdict: 'fail', reason: problems.join('; '), perNode, unionFraction };
  }
  if (unionFraction < minScreenFraction) {
    return {
      verdict: 'fail',
      reason: `the framed subject covers ${pct(unionFraction)} of the screen, expected at least ${pct(minScreenFraction)} - the camera is too far away or looks past it`,
      perNode, unionFraction,
    };
  }
  return { verdict: 'ok', perNode, unionFraction };
}

/**
 * `expectActivity`: at least `minCount` moving units (`kind: 'mu'`) or vehicles (`'vehicle'`) exist,
 * and with `inView` (default true) at least that many of them overlap the camera view.
 *
 * raw = { camera: { view, proj }, items: [{ id, min, max }] }
 */
export function expectActivityVerdict(raw, { kind, minCount = 1, inView = true } = {}) {
  const noun = kind === 'vehicle' ? 'vehicle' : 'moving unit';
  const items = raw?.items ?? [];
  if (items.length === 0) {
    return { verdict: 'fail', reason: `no ${noun}s in the scene at all (expected at least ${minCount}) - is the simulation running and the source/fleet active?`, present: 0, inViewCount: 0 };
  }
  let inViewCount = 0;
  for (const item of items) {
    const p = projectBox(item.min, item.max, raw.camera.view, raw.camera.proj);
    if (p.inFront && p.overlapsView) inViewCount++;
  }
  const counted = inView ? inViewCount : items.length;
  if (counted < minCount) {
    return {
      verdict: 'fail',
      reason: inView
        ? `expected at least ${minCount} ${noun}${minCount === 1 ? '' : 's'} in view, found ${inViewCount} in view of ${items.length} present - the camera is not looking at the traffic`
        : `expected at least ${minCount} ${noun}${minCount === 1 ? '' : 's'}, found ${items.length}`,
      present: items.length, inViewCount,
    };
  }
  return { verdict: 'ok', present: items.length, inViewCount };
}
