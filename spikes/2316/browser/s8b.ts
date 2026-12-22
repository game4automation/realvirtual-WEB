// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2316 Phase A2, S8b (spike): the Node scenes (rod-model / rope-scenes) in a browser with a
// tube render. Fixed-step accumulator like the region runtime (real time in, whole steps out),
// gripper targets evaluated per substep. Records per frame: interval, substeps, mj_step time,
// tube update time, render call time. Result on window.__s8b for the Playwright runner.
import * as THREE from 'three';
import loadMuJoCo from '@mujoco/mujoco';
import { RodWorld, type MuJoCo } from '../rod-world';
import { buildRodModel, stiffnessMapping } from '../rod-model';
import { pendulumTargets, ropeSkipOptions, ropeSkipTargets, ROPE_SKIP_DEFAULT, STIFF_CONTACT, STIFF_EDGE, type RopeSkip } from '../rope-scenes';
import { buildRopeSpec, type SpecRope } from '../spec-rope';

type Scene = 'pendulum' | 'circle' | 'circle1ms' | 'recompile';
const query = new URLSearchParams(location.search);
const sceneName = (query.get('scene') ?? 'circle') as Scene;
const seconds = Number(query.get('seconds') ?? 60);
const backend = query.get('backend') ?? 'spec';
const hud = document.getElementById('hud')!;
const MAX_SUBSTEPS = 64;

const pct = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
const stats = (values: number[]) => {
  const s = [...values].sort((a, b) => a - b);
  return { p50: pct(s, 0.5), p95: pct(s, 0.95), p99: pct(s, 0.99), max: s.at(-1) ?? 0, mean: s.reduce((a, b) => a + b, 0) / Math.max(1, s.length) };
};

/** MuJoCo is Z-up metres, three.js Y-up: (x, y, z) -> (x, z, -y). */
const toThree = (p: ArrayLike<number>, i: number, out: THREE.Vector3) => out.set(p[3 * i], p[3 * i + 2], -p[3 * i + 1]);

/** Tube with a fixed topology; update() rewrites positions and normals in place (no allocation). */
class RopeTube {
  readonly mesh: THREE.Mesh;
  private readonly position: THREE.BufferAttribute;
  private readonly normal: THREE.BufferAttribute;
  private readonly pts: THREE.Vector3[];
  private readonly t = new THREE.Vector3();
  private readonly n = new THREE.Vector3(0, 1, 0);
  private readonly b = new THREE.Vector3();
  private readonly prevT = new THREE.Vector3();
  private readonly axis = new THREE.Vector3();
  private readonly v = new THREE.Vector3();
  constructor(private readonly count: number, private readonly radius: number, private readonly radial = 10) {
    const g = new THREE.BufferGeometry();
    this.position = new THREE.BufferAttribute(new Float32Array(count * radial * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.normal = new THREE.BufferAttribute(new Float32Array(count * radial * 3), 3).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('position', this.position);
    g.setAttribute('normal', this.normal);
    const index: number[] = [];
    for (let i = 0; i < count - 1; i++) for (let j = 0; j < radial; j++) {
      const a = i * radial + j, b = i * radial + (j + 1) % radial, c = a + radial, d = b + radial;
      index.push(a, c, b, b, c, d);
    }
    g.setIndex(index);
    this.pts = Array.from({ length: count }, () => new THREE.Vector3());
    this.mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: 0xff8f00, roughness: 0.55, metalness: 0.05 }));
    this.mesh.frustumCulled = false;
  }
  update(p: ArrayLike<number>) {
    const { pts, t, n, b, prevT, axis, v, radial, radius } = this;
    for (let i = 0; i < this.count; i++) toThree(p, i, pts[i]);
    for (let i = 0; i < this.count; i++) {
      t.subVectors(pts[Math.min(i + 1, this.count - 1)], pts[Math.max(i - 1, 0)]).normalize();
      if (i === 0) { n.set(0, 1, 0); if (Math.abs(t.y) > 0.9) n.set(1, 0, 0); }
      else { // parallel transport of the normal from the previous ring
        axis.crossVectors(prevT, t);
        const s = axis.length();
        if (s > 1e-8) n.applyAxisAngle(axis.multiplyScalar(1 / s), Math.atan2(s, prevT.dot(t)));
      }
      n.addScaledVector(t, -n.dot(t)).normalize();
      b.crossVectors(t, n);
      for (let j = 0; j < radial; j++) {
        const a = 2 * Math.PI * j / radial;
        v.copy(n).multiplyScalar(Math.cos(a)).addScaledVector(b, Math.sin(a));
        const k = i * radial + j;
        this.normal.setXYZ(k, v.x, v.y, v.z);
        this.position.setXYZ(k, pts[i].x + radius * v.x, pts[i].y + radius * v.y, pts[i].z + radius * v.z);
      }
      prevT.copy(t);
    }
    this.position.needsUpdate = true;
    this.normal.needsUpdate = true;
  }
}

async function main() {
  const mj = await loadMuJoCo() as unknown as MuJoCo;
  // ── physics ────────────────────────────────────────────────────────────────
  const skip: RopeSkip = sceneName === 'circle1ms'
    ? { ...ROPE_SKIP_DEFAULT, timestep: 0.001, edgeSolref: [0.002, 1], weldSolref: [0.002, 1] }
    : { ...ROPE_SKIP_DEFAULT };
  let world: RodWorld;
  let rope: SpecRope | undefined;
  let targets: (t: number) => number[][];
  let restLengthMm: number;
  if (sceneName === 'pendulum') {
    // Phase A S3 production row: cable on the table, runtime grip, lift, swing +-300 mm at 1 Hz.
    world = RodWorld.fromXml(mj, { ...STIFF_EDGE, ...STIFF_CONTACT });
    world.settle(1);
    world.anchors.forEach((_, k) => world.attach(k));
    const origins = world.anchors.map((_, k) => world.anchor(k));
    const t0 = world.data.time;
    targets = t => pendulumTargets(origins, t - t0);
    restLengthMm = 1000;
  } else {
    if (sceneName === 'recompile' && backend === 'spec') {
      rope = buildRopeSpec(mj, ropeSkipOptions(skip));
      world = new RodWorld(mj, rope.compile(), rope.layout);
    } else {
      world = RodWorld.fromXml(mj, ropeSkipOptions(skip));
    }
    targets = t => ropeSkipTargets(skip, t);
    restLengthMm = skip.lengthMm;
  }
  const dt = world.layout.timestep;
  const recompile = (bend: number, damping: number) => {
    if (rope) {
      const m = stiffnessMapping(bend, bend, damping);
      rope.flex.young = m.young; rope.flex.shear = m.shear; rope.flex.damping = m.damping;
      return rope.compile();
    }
    const vfs = new mj.MjVFS();
    try {
      return mj.MjModel.from_xml_string(
        buildRodModel({ ...ropeSkipOptions(skip), bendStiffness: bend, twistStiffness: bend, damping }).xml, vfs);
    } finally { vfs.delete(); }
  };

  // ── three scene ────────────────────────────────────────────────────────────
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(1);
  renderer.setSize(innerWidth, innerHeight);
  document.body.appendChild(renderer.domElement);
  const gl = renderer.getContext();
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  const gpu = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : 'unknown';
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x14181c);
  const camera = new THREE.PerspectiveCamera(45, innerWidth / innerHeight, 0.05, 50);
  if (sceneName === 'pendulum') { camera.position.set(1.3, 0.9, 1.6); camera.lookAt(0, 0.3, 0); }
  else { camera.position.set(1.9, 1.5, 2.2); camera.lookAt(0, 1.0, 0); }
  scene.add(new THREE.HemisphereLight(0xffffff, 0x334455, 1.1));
  const sun = new THREE.DirectionalLight(0xffffff, 1.6); sun.position.set(2, 4, 3); scene.add(sun);
  const table = new THREE.Mesh(new THREE.BoxGeometry(4, 0.04, 4), new THREE.MeshStandardMaterial({ color: 0x37474f, roughness: 0.9 }));
  table.position.y = 0; scene.add(table);
  scene.add(new THREE.GridHelper(4, 16, 0x546e7a, 0x2b3940).translateY(0.0205));
  const grippers = world.anchors.map(() => {
    const g = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.06, 0.06), new THREE.MeshStandardMaterial({ color: 0x4fc3f7, roughness: 0.4 }));
    scene.add(g); return g;
  });
  const tube = new RopeTube(world.bodies.length, world.layout.radius);
  scene.add(tube.mesh);
  addEventListener('resize', () => { renderer.setSize(innerWidth, innerHeight); camera.aspect = innerWidth / innerHeight; camera.updateProjectionMatrix(); });

  // ── loop ───────────────────────────────────────────────────────────────────
  const WARMUP_S = sceneName === 'pendulum' ? 2 : 4.5; // lift / run-up excluded from the statistics
  const intervals: number[] = [], stepMs: number[] = [], readMs: number[] = [], substeps: number[] = [], tubeMs: number[] = [], renderMs: number[] = [];
  const compileMs: number[] = [], swapMs: number[] = [], heap: number[] = [], hitchMs: number[] = [];
  let acc = 0, last = performance.now(), start = 0, measuring = false, capHits = 0, exploded = '', maxGapMm = 0, maxStretchPct = 0;
  let stepCount = 0, stepTotal = 0, recompiles = 0, nextRecompile = 1, kept = 0, pendingHitch = false;
  const began = performance.now();
  const v = new THREE.Vector3();

  const frame = (now: number) => {
    const interval = now - last; last = now;
    const elapsed = (now - began) / 1000;
    if (!measuring && elapsed >= WARMUP_S) { measuring = true; start = now; }
    acc += Math.min(interval, 100) / 1000;
    let n = Math.floor(acc / dt);
    if (n > MAX_SUBSTEPS) { n = MAX_SUBSTEPS; acc = 0; if (measuring) capHits++; } else acc -= n * dt;
    let cost = 0, read = 0;
    let p: number[] = [];
    try {
      if (sceneName === 'recompile' && measuring && recompiles < 50 && (now - start) / 1000 >= nextRecompile) {
        const i = recompiles++;
        nextRecompile += 1;
        let t = performance.now();
        const next = recompile(i % 2 ? 0.1 : 0.4, i % 2 ? 0.1 : 0.3);
        compileMs.push(performance.now() - t);
        t = performance.now();
        if (world.swapModel(next).kept) kept++;
        swapMs.push(performance.now() - t);
        heap.push(world.heapBytes());
        pendingHitch = true;
      }
      // One clock pair around the whole substep loop: performance.now() is coarsened to 0.1 ms in
      // the browser, so per-step readings would be noise. Includes the gripper (mocap) writes.
      const s0 = performance.now();
      for (let i = 0; i < n; i++) {
        targets(world.data.time + dt).forEach((q, k) => world.moveAnchor(k, q));
        world.step();
      }
      const s1 = performance.now();
      p = world.snapshot(); // mj_forward + copy of the vertex positions out of the heap
      cost = s1 - s0;
      read = performance.now() - s1;
    } catch (error) { exploded = String(error); }
    const t1 = performance.now();
    if (p.length) tube.update(p);
    world.anchors.forEach((_, k) => { const a = world.anchor(k); grippers[k].position.copy(v.set(a[0], a[2], -a[1])); });
    const t2 = performance.now();
    renderer.render(scene, camera);
    const t3 = performance.now();
    if (measuring) {
      intervals.push(interval); stepMs.push(cost); readMs.push(read); substeps.push(n); tubeMs.push(t2 - t1); renderMs.push(t3 - t2);
      if (pendingHitch) { hitchMs.push(interval); pendingHitch = false; }
      stepCount += n; stepTotal += cost;
      if (p.length) {
        maxGapMm = Math.max(maxGapMm, world.maxGapMm(p));
        maxStretchPct = Math.max(maxStretchPct, (world.polylineMm(p) / restLengthMm - 1) * 100);
      }
    }
    const measured = measuring ? (now - start) / 1000 : 0;
    if (intervals.length % 30 === 0) hud.textContent = `${sceneName} ${measured.toFixed(0)} / ${seconds} s   ${(1000 / interval).toFixed(0)} fps   ${n} substeps   step ${cost.toFixed(2)} ms`;
    if (exploded || measured >= seconds) {
      const simSeconds = stepCount * dt;
      (window as unknown as { __s8b: unknown }).__s8b = { done: true, scene: sceneName, backend: sceneName === 'recompile' ? backend : 'text', gpu,
        userAgent: navigator.userAgent, viewport: [innerWidth, innerHeight], vertices: world.bodies.length, timestepMs: dt * 1000,
        measuredSeconds: measured, frames: intervals.length, fps: intervals.length / measured,
        frameIntervalMs: stats(intervals), substepsPerFrame: stats(substeps), stepMsPerFrame: stats(stepMs),
        stepMsPerStep: stepTotal / Math.max(1, stepCount), readbackMsPerFrame: stats(readMs), tubeMsPerFrame: stats(tubeMs), renderCallMsPerFrame: stats(renderMs),
        simSecondsPerWallSecond: simSeconds / measured, substepCapHits: capHits, exploded, maxGapMm, maxStretchPct,
        ...(sceneName === 'recompile' ? { recompiles, stateKept: kept, compileMs: stats(compileMs), swapMs: stats(swapMs),
          frameIntervalAtRecompileMs: stats(hitchMs), heapStartBytes: heap[0], heapEndBytes: heap.at(-1), heapGrowthBytes: (heap.at(-1) ?? 0) - (heap[0] ?? 0) } : {}) };
      hud.textContent += '   DONE';
      return;
    }
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
}

main().catch(error => {
  hud.textContent = String(error);
  (window as unknown as { __s8b: unknown }).__s8b = { done: true, failed: String(error) };
});
