// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Tutorial recorder — page-side probes for framing and content checks.
 *
 * Each probe is a SELF-CONTAINED function (no closure over this module): `runProbe` serialises it
 * with `toString()` and evaluates it in the page, so it may only use its argument and globals. They
 * return plain JSON raw values; every decision is made in `framing-check.mjs`.
 *
 * Only EXISTING viewer API is used - nothing was added to the runtime:
 *  - `viewer.registry.findNodeForUser(path)` / `getNode(path)` / `forEachNode(cb)` (node lookup),
 *  - `viewer.computeNodeBounds(nodes)` (world bounds, also for baked nodes - plan-754/756),
 *  - `viewer.camera`, `viewer.controls.target`,
 *  - the registry query `transport.status` through `window.__rvRecording.execute` (moving units).
 *
 * A probe takes `(arg, viewer = window.viewer)` so a node test can hand it a fake viewer.
 */

/**
 * The page-side source of `probe(arg)`: a probe may call the helper probes listed in `deps`
 * (their declarations are emitted next to it, since a serialised function has no closure).
 */
export function probeSource(probe, arg, deps = []) {
  return `(() => { ${deps.map((d) => d.toString()).join('\n')}\nreturn (${probe.toString()})(${JSON.stringify(arg ?? null)}); })()`;
}

/** Runs `probe(arg)` in the page and returns its JSON result. */
export function runProbe(page, probe, arg, deps = []) {
  return page.evaluate(probeSource(probe, arg, deps));
}

/** The helper probes each probe calls (kept here so the node test evaluates the same source). */
export const PROBE_DEPS = Object.freeze({ gatherFocusRaw: () => [gatherNodeBoundsRaw] });

/** Resolves node paths (exact, or glob with * inside a segment and ** across segments) - copy of the pick glob. */
export function gatherNodeBoundsRaw(arg, viewer = globalThis.window?.viewer) {
  if (!viewer?.camera || !viewer.registry) throw new Error('page has no window.viewer with a camera and a node registry');
  const reg = viewer.registry;
  const globRe = (glob) => {
    let re = '^';
    for (let i = 0; i < glob.length; i++) {
      const c = glob[i];
      if (c === '*' && glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { re += '(?:.*/)?'; i++; } else re += '.*'; }
      else if (c === '*') re += '[^/]*';
      else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    return new RegExp(`${re}$`);
  };
  const items = [];
  const missing = [];
  const seen = new Set();
  const push = (path, node) => {
    if (seen.has(node)) return;
    seen.add(node);
    const box = viewer.computeNodeBounds([node]);
    items.push(box.isEmpty()
      ? { path, empty: true }
      : { path, empty: false, min: box.min.toArray(), max: box.max.toArray() });
  };
  for (const path of arg.paths) {
    if (path.includes('*')) {
      const re = globRe(path);
      let hits = 0;
      reg.forEachNode((p, node) => { if (re.test(p)) { hits++; push(p, node); } });
      if (hits === 0) missing.push(path);
    } else {
      const node = reg.findNodeForUser ? reg.findNodeForUser(path)?.node : reg.getNode(path);
      if (node) push(path, node); else missing.push(path);
    }
  }
  const cam = viewer.camera;
  cam.updateMatrixWorld(true);
  cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
  return {
    camera: { view: [...cam.matrixWorldInverse.elements], proj: [...cam.projectionMatrix.elements] },
    items, missing,
  };
}

/** Raw values for `camera {focus}`: union bounds of the nodes, field of view, aspect, current view direction. */
export function gatherFocusRaw(arg, viewer = globalThis.window?.viewer) {
  const raw = gatherNodeBoundsRaw({ paths: arg.paths }, viewer);
  const cam = viewer.camera;
  const target = viewer.controls?.target;
  const live = raw.items.filter((i) => !i.empty);
  let min = null; let max = null;
  for (const i of live) {
    min = min ? min.map((v, k) => Math.min(v, i.min[k])) : [...i.min];
    max = max ? max.map((v, k) => Math.max(v, i.max[k])) : [...i.max];
  }
  return {
    missing: raw.missing,
    empty: raw.items.filter((i) => i.empty).map((i) => i.path),
    min, max,
    fovDeg: cam.fov ?? 50,
    aspect: cam.aspect ?? 16 / 9,
    currentDir: target ? [cam.position.x - target.x, cam.position.y - target.y, cam.position.z - target.z] : null,
  };
}

/**
 * Raw values for `expectActivity`: boxes of all vehicles (nodes carrying an Agv / AgvBehavior
 * component, the same rule as the recorder's `pick moving-vehicle`) or of all moving units
 * (the `transport.status` query's `mus[].bounds`, answered with `verbose: true`).
 */
export async function gatherActivityRaw(arg, viewer = globalThis.window?.viewer) {
  if (!viewer?.camera) throw new Error('page has no window.viewer with a camera');
  const cam = viewer.camera;
  cam.updateMatrixWorld(true);
  cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
  const items = [];
  let queryError = null;
  if (arg.kind === 'vehicle') {
    const globRe = (glob) => {
      let re = '^';
      for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === '*' && glob[i + 1] === '*') { i++; if (glob[i + 1] === '/') { re += '(?:.*/)?'; i++; } else re += '.*'; }
        else if (c === '*') re += '[^/]*';
        else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      }
      return new RegExp(`${re}$`);
    };
    const re = globRe(arg.among ?? '**');
    viewer.registry?.forEachNode((path, node) => {
      const components = node.userData?.realvirtual;
      if (!re.test(path) || !(components?.Agv != null || components?.AgvBehavior != null)) return;
      const box = viewer.computeNodeBounds([node]);
      if (!box.isEmpty()) items.push({ id: path, min: box.min.toArray(), max: box.max.toArray() });
    });
  } else {
    const rec = globalThis.window?.__rvRecording;
    if (!rec) throw new Error('window.__rvRecording is unavailable; the page requires ?recording=1');
    // The boxes are part of the verbose answer only; the default answer is compact rows.
    const result = await rec.execute('transport.status', { verbose: true });
    if (!result?.ok) queryError = result?.reason ?? 'transport.status failed';
    else if (result.value?.error) queryError = String(result.value.error);
    else {
      for (const mu of result.value?.mus ?? []) {
        if (mu?.bounds?.min && mu?.bounds?.max) items.push({ id: String(mu.id ?? mu.name), min: mu.bounds.min, max: mu.bounds.max });
      }
    }
  }
  return {
    camera: { view: [...cam.matrixWorldInverse.elements], proj: [...cam.projectionMatrix.elements] },
    items, queryError,
  };
}
