// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Numeric geometry for blueprint validation and construction. X/Z in family-local mm. */
import type { BlueprintLimits, BlueprintOp, BlueprintVec3 } from './rv-parametric-blueprint';

type Point = [number, number];
type Edge = { a: Point; b: Point; i: number; t: number; o: Point; r: number };
type Offset = Extract<BlueprintOp, { op: 'offset' }>;
export type ContourOp = Offset | Extract<BlueprintOp, { op: 'shape' }>;
type Limits = Pick<BlueprintLimits, 'maxContourPoints' | 'maxSegments' | 'maxSegmentPairTests'>;
export interface BlueprintContour {
  xy: Float64Array;
  holes: Uint32Array;
  points: number;
  area: number;
  polygon: number;
  pairTests: number;
}
const { abs, atan, atan2, cos, sin, hypot, PI, sign, tan, sqrt, ceil, max, min } = Math;
const EPS = 1e-8, CLOSE = 1e-6;
const add = ([x,y]: Point, [u,v]: Point): Point => [x+u,y+v];
const sub = ([x,y]: Point, [u,v]: Point): Point => [x-u,y-v];
const mul = ([x,y]: Point, s: number): Point => [x*s,y*s];
const dot = ([x,y]: Point, [u,v]: Point) => x*u+y*v;
const cross = ([x,y]: Point, [u,v]: Point) => x*v-y*u;
const left = ([x,y]: Point): Point => [-y,x];
const length = ([x,y]: Point) => hypot(x,y);
const dist = (a: Point, b: Point) => length(sub(a,b));
const unit = (a: Point) => mul(a,1/length(a));
const angle = (a: Point,b: Point) => atan2(cross(a,b),dot(a,b));
const line = (a: Point,b: Point,i: number): Edge => ({ a,b,i,t:0,o:a,r:0 });
const arc = (a: Point,b: Point,i: number,o: Point,t: number,r: number): Edge => ({ a,b,i,o,t,r });
const tangent = (s: Edge,p: Point) => s.t ? mul(left(unit(sub(p,s.o))),sign(s.t)) : unit(sub(s.b,s.a));

function invalid(i: number, message: string): never {
  throw new Error(`vertex ${i}: ${message}`);
}
export function blueprintLimit(message: string): never {
  throw Object.assign(new Error(message), { code: 'blueprint-limit' });
}
export function safeCount(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) blueprintLimit('unsafe allocation count');
  return n;
}
export function arcSteps(r: number, turn: number, cap: number): number {
  // Avoid cancellation in acos(1 - error/r) on shallow arcs.
  const step = r <= .1 ? PI/2 : 4*Math.asin(sqrt(.05/r));
  const n = safeCount(max(2,ceil(abs(turn)/step)));
  if (n > cap) blueprintLimit('arc exceeds maxSegments');
  return n;
}
function bulge(a: Point, b: Point, k: number, i: number): Edge {
  const c = dist(a,b);
  if (!Number.isFinite(c) || c <= EPS || !Number.isFinite(k)) invalid(i,'invalid chord or bulge');
  if (abs(k) < 1e-9) return line(a,b,i);
  const r = c/4*(abs(k)+1/abs(k));
  const o = add(mul(add(a,b),.5),mul(left(sub(b,a)),(1/k-k)/4));
  if (![...o,r].every(Number.isFinite)) invalid(i,'non-finite arc');
  return arc(a,b,i,o,4*atan(k),r);
}
function point(s: Edge, f: number): Point {
  if (f === 0) return s.a;
  if (f === 1) return s.b;
  if (!s.t) return add(s.a,mul(sub(s.b,s.a),f));
  const q = sub(s.a,s.o), h = s.t*f;
  return add(s.a,add(mul(q,-2*sin(h/2)**2),mul(left(q),sin(h))));
}
function parameter(s: Edge, p: Point): number {
  if (dist(s.a,p) <= EPS) return 0;
  if (dist(s.b,p) <= EPS) return 1;
  if (!s.t) {
    const d = sub(s.b,s.a);
    return dot(sub(p,s.a),d)/dot(d,d);
  }
  const w = angle(sub(s.a,s.o),sub(p,s.o))*sign(s.t);
  return (w < 0 ? w+2*PI : w)/abs(s.t);
}
function on(s: Edge, p: Point): boolean {
  const f = parameter(s,p);
  return f >= 0 && f <= 1 && dist(point(s,f),p) <= EPS;
}

// Finite primitives. Include tangencies and witnesses for coincident spans.
function hits(a: Edge,b: Edge): Point[] {
  const u = sub(a.b,a.a), v = sub(b.b,b.a);
  const candidates = [a.a,a.b,b.a,b.b];
  if (!a.t && !b.t) {
    const det = cross(u,v);
    if (det) candidates.push(add(a.a,mul(u,cross(sub(b.a,a.a),v)/det)));
  } else if (!a.t || !b.t) {
    if (a.t) return hits(b,a);
    const w = unit(u), m = add(a.a,mul(w,dot(sub(b.o,a.a),w)));
    const h = dist(m,b.o);
    if (h <= b.r+EPS) {
      const off = mul(w,sqrt(max(0,(b.r-h)*(b.r+h))));
      candidates.push(add(m,off),sub(m,off));
    }
  } else {
    const l = dist(a.o,b.o);
    if (l <= EPS) candidates.push(point(a,.5),point(b,.5));
    else if (l <= a.r+b.r+EPS && l >= abs(a.r-b.r)-EPS) {
      const w = unit(sub(b.o,a.o)), x = ((a.r-b.r)*(a.r+b.r)/l+l)/2;
      const m = add(a.o,mul(w,x)), off = mul(left(w),sqrt(max(0,(a.r-x)*(a.r+x))));
      candidates.push(add(m,off),sub(m,off));
    }
  }
  return candidates.filter(p => on(a,p) && on(b,p));
}

export interface PairCounter { tests: number }
function simple(rings: Edge[][], closed: boolean, work: PairCounter, cap: number): void {
  const sorted = rings.flatMap(ring => ring.map((s,j) => {
    if (![...s.a,...s.b,...s.o,s.r,s.t].every(Number.isFinite) || dist(s.a,s.b) <= EPS) invalid(s.i,'collapsed or non-finite edge');
    const lo: Point = [min(s.a[0],s.b[0]),min(s.a[1],s.b[1])];
    const hi: Point = [max(s.a[0],s.b[0]),max(s.a[1],s.b[1])];
    if (s.t) for (const axis of [0,1]) for (const dir of [-1,1]) {
      const p: Point = [...s.o];
      p[axis] += dir*s.r;
      if (parameter(s,p) <= 1) {
        lo[axis] = min(lo[axis],p[axis]);
        hi[axis] = max(hi[axis],p[axis]);
      }
    }
    return { s,j,lo,hi,ring };
  })).sort((a,b) => a.lo[0]-b.lo[0]);
  for (let i=0; i<sorted.length; i++) {
    const a = sorted[i];
    for (let j=i+1; j<sorted.length; j++) {
      const b = sorted[j];
      if (b.lo[0] > a.hi[0]+EPS) break;
      if (work.tests >= cap) blueprintLimit('maxSegmentPairTests exceeded');
      work.tests++;
      if (b.lo[1] > a.hi[1]+EPS || a.lo[1] > b.hi[1]+EPS) continue;
      const adjacent = (x: typeof a,y: typeof a) => x.ring === y.ring &&
        (x.j+1 === y.j || (closed && !y.j && x.j+1 === x.ring.length));
      for (const p of hits(a.s,b.s)) {
        if ((adjacent(a,b) && dist(p,b.s.a) <= EPS) || (adjacent(b,a) && dist(p,a.s.a) <= EPS)) continue;
        invalid(b.s.i,'intersection with vertex '+a.s.i);
      }
    }
  }
}

// Half-open ray crossing. Split arcs at vertical extrema so a tangent counts twice or zero.
function inside([x,z]: Point, ring: Edge[]): boolean {
  let yes = false;
  for (const s of ring) {
    const cuts = [0,1];
    if (s.t) for (const dz of [-s.r,s.r]) {
      const f = parameter(s,[s.o[0],s.o[1]+dz]);
      if (f > 0 && f < 1) cuts.push(f);
    }
    cuts.sort((a,b) => a-b);
    for (let i=1; i<cuts.length; i++) {
      const a = point(s,cuts[i-1]), b = point(s,cuts[i]);
      if ((a[1] > z) === (b[1] > z)) continue;
      const dz = abs(z-s.o[1]);
      const at = s.t ? s.o[0]+sign((b[1]-a[1])*s.t)*sqrt(max(0,(s.r-dz)*(s.r+dz)))
        : a[0]+(b[0]-a[0])*(z-a[1])/(b[1]-a[1]);
      if (x < at) yes = !yes;
    }
  }
  return yes;
}
function containment(rings: Edge[][]): void {
  for (let i=1; i<rings.length; i++) {
    const p = rings[i][0];
    if (!inside(p.a,rings[0]) || rings.some((r,j) => j && j !== i && inside(p.a,r))) invalid(p.i,'hole containment');
  }
}

function fillet(edges: Edge[], r: number): Edge[] {
  if (!Number.isFinite(r) || r < 0) invalid(0,'cornerRadiusMm');
  if (!r) return edges;
  const trims = edges.map((b,i): { t: number; curve?: Edge } => {
    const a = edges.at(i-1)!;
    if (a.t || b.t) return { t:0 };
    const u = tangent(a,a.b), v = tangent(b,b.a), turn = angle(u,v);
    if (abs(turn) < 1e-12) return { t:0 };
    const t = r*tan(abs(turn)/2), p = sub(b.a,mul(u,t)), q = add(b.a,mul(v,t));
    return { t,curve:arc(p,q,i,add(p,mul(left(u),sign(turn)*r)),turn,r) };
  });
  const out: Edge[] = [];
  for (const [i,s] of edges.entries()) {
    const a = trims[i], b = trims[(i+1)%edges.length];
    if (a.curve) out.push(a.curve);
    if (s.t) out.push(s);
    else {
      const remaining = dist(s.a,s.b)-a.t-b.t;
      if (remaining < -EPS) invalid(i,'combined trims exceed edge length');
      if (remaining > EPS) out.push(line(a.curve?.b ?? s.a,b.curve?.a ?? s.b,i));
      else if (a.curve) a.curve.b = b.curve?.a ?? s.b;
      else if (b.curve) b.curve.a = s.a;
    }
  }
  return out;
}
function parallel(s: Edge, d: number): Edge {
  if (s.t && s.r <= abs(d)) invalid(s.i,'delta must be smaller than radius');
  const shift = (p: Point) => add(p,mul(left(tangent(s,p)),d));
  const a = shift(s.a), b = shift(s.b);
  return s.t ? arc(a,b,s.i,s.o,s.t,s.r-sign(s.t)*d) : line(a,b,s.i);
}
function rail(edges: Edge[], d: number, closed: boolean, join: Offset['joinType']): Edge[] {
  const sides = edges.map(s => parallel(s,d)), links: Edge[][] = sides.map(() => []);
  const trims = sides.map(s => ({ start:0,end:1,a:s.a,b:s.b }));
  for (let j=closed ? 0 : 1; j<sides.length; j++) {
    const i = (j+sides.length-1)%sides.length, a = sides[i], b = sides[j];
    const u = tangent(a,a.b), v = tangent(b,b.a), turn = angle(u,v), p = edges[j].a;
    if (PI-abs(turn) < 1e-9) invalid(j,'reversal');
    const miter = join === 'miter' && cos(turn/2) >= .5-1e-14;
    // A round join samples at least two chords. Snap both rails together
    // if a chord or straight link would collapse at the contour tolerance.
    const link = join === 'round' ? 2*abs(d)*sin(abs(turn)/4) : abs(d)*tan(abs(turn)/(miter ? 2 : 4));
    if (abs(turn) < 1e-10 || link <= EPS) { trims[j].a = a.b; continue; }
    if (turn*d > 0) {
      const [m] = hits(a,b).sort((x,y) => dist(x,p)-dist(y,p));
      if (!m) invalid(j,'no inner trim');
      trims[i].end = parameter(a,m);
      trims[j].start = parameter(b,m);
      trims[i].b = trims[j].a = m;
    } else if (join === 'round') links[i].push(arc(a.b,b.a,j,p,turn,abs(d)));
    else {
      const q = add(a.b,mul(u,link)), w = sub(b.a,mul(v,link));
      links[i].push(line(a.b,q,j));
      if (!miter) links[i].push(line(q,w,j));
      links[i].push(line(miter ? q : w,b.a,j));
    }
  }
  return sides.flatMap((s,i) => {
    const { start,end,a,b } = trims[i];
    if (end-start <= 1e-12) invalid(i,'overlapping trims');
    return [{ ...s,a,b,t:s.t*(end-start) },...links[i]];
  });
}
function reverse(ring: Edge[]): Edge[] {
  return ring.slice().reverse().map(s => ({ ...s,a:s.b,b:s.a,t:-s.t }));
}
function green(ring: Edge[]): number {
  const origin = ring[0].a;
  return ring.reduce((sum,s) => sum+(cross(sub(s.a,origin),sub(s.b,origin))+s.r*s.r*(s.t-sin(s.t)))/2,0);
}
function band(edges: Edge[], { delta:d,closed=false,joinType='round',endType }: Offset): Edge[][] {
  if (!(Number.isFinite(d) && d > 0) || (closed && endType !== undefined) ||
      !['round','square','miter'].includes(joinType) || !['round','butt'].includes(endType ?? 'butt')) invalid(0,'offset options');
  const a = rail(edges,-d,closed,joinType), b = reverse(rail(edges,d,closed,joinType));
  if (closed) return abs(green(a)) > abs(green(b)) ? [a,b] : [b,a];
  const cap = (u: Point,v: Point,o: Point,i: number) => endType === 'round' ? arc(u,v,i,o,PI,d) : line(u,v,i);
  return [[...a,cap(a.at(-1)!.b,b[0].a,edges.at(-1)!.b,edges.length),...b,cap(b.at(-1)!.b,a[0].a,edges[0].a,0)]];
}

export function closedCount(values: number[], stride: 2 | 3, closed: boolean): number {
  const j = values.length-stride;
  return values.length/stride - (closed && j > 0 && hypot(values[j]-values[0],values[j+1]-values[1],
    stride === 3 ? values[j+2]-values[2] : 0) <= CLOSE ? 1 : 0);
}

/** Only for new operations/options. Legacy shapes retain their original buffer and winding (D13). */
export function buildContour(op: ContourOp, data: Record<string,number[]>, limits: Limits,
  work: PairCounter = { tests:0 }): BlueprintContour {
  const closed = op.op === 'shape' || !!op.closed;
  const keys = op.op === 'offset' ? [op.path] : [op.outline,...(op.holes ?? [])];
  if (op.op === 'shape' && op.holeBulges && op.holeBulges.length !== keys.length-1) invalid(0,'holeBulges');
  let raw = 0;
  const paths = keys.map((key,h) => {
    const xy = data[key], name = h && op.op === 'shape' ? op.holeBulges?.[h-1] : op.bulges;
    if (!xy || xy.length%2 || !xy.every(Number.isFinite)) invalid(0,'invalid path '+key);
    const n = closedCount(xy,2,closed);
    if (n < (op.op === 'shape' ? 3 : 2)) invalid(0,'too few points in '+key);
    raw = safeCount(raw+n);
    if (raw > limits.maxContourPoints) blueprintLimit('input exceeds maxContourPoints');
    const ks = name === undefined ? undefined : data[name];
    if (name !== undefined && (!ks || !ks.every(Number.isFinite) || (ks.length !== n && ks.length !== xy.length/2))) invalid(0,'invalid bulges '+name);
    if (!closed && ks && ks[n-1] !== 0) invalid(n-1,'last bulge of open path must be zero');
    const p = (i: number): Point => [xy[2*i],xy[2*i+1]];
    return Array.from({ length:closed ? n : n-1 }, (_,i) => bulge(p(i),p((i+1)%n),ks?.[i] ?? 0,i));
  });
  const check = (rings: Edge[][], cyclic = true) => {
    simple(rings,cyclic,work,limits.maxSegmentPairTests);
    containment(rings);
  };
  check(paths,closed);
  const rings = op.op === 'offset' ? band(paths[0],op) : paths.map(es => fillet(es,op.cornerRadiusMm ?? 0));
  let points = 0, area = 0;
  const steps = rings.map((ring,i) => {
    const signed = green(ring);
    if (!signed || !Number.isFinite(signed)) invalid(0,'degenerate contour');
    if ((i ? -1 : 1)*signed < 0) rings[i] = reverse(ring);
    area += (i ? -1 : 1)*abs(signed);
    return rings[i].map(s => {
      const n = s.t ? arcSteps(s.r,s.t,limits.maxSegments) : 1;
      points = safeCount(points+n);
      if (points > limits.maxContourPoints) blueprintLimit('samples exceed maxContourPoints');
      return n;
    });
  });
  if (op.op === 'offset' || op.cornerRadiusMm) check(rings);
  const xy = new Float64Array(safeCount(2*points)), holes = new Uint32Array(rings.length-1);
  let cursor = 0, polygon = 0;
  const polys = rings.map((ring,i) => {
    if (i) holes[i-1] = cursor;
    const poly: Edge[] = [];
    for (const [k,s] of ring.entries()) {
      const count = steps[i][k];
      let a = s.a;
      for (let j=1; j<=count; j++) {
        const b = point(s,j/count);
        xy.set(a,2*cursor++);
        poly.push(line(a,b,s.i));
        a = b;
      }
    }
    const signed = green(poly);
    if (poly.length < 3 || !(i ? signed < 0 : signed > 0)) invalid(0,'degenerate polygon');
    polygon += signed;
    return poly;
  });
  if (rings.some(r => r.some(s => s.t))) check(polys);
  if (!(area > 0 && polygon > 0 && Number.isFinite(area+polygon))) invalid(0,'invalid area');
  return { points,xy,holes,area,polygon,pairTests:work.tests };
}

type Triple = BlueprintVec3;
export interface SweepFrame { q: Triple; T: Triple; R: Triple; U: Triple; direction?: Triple }
const difference = (a: Triple,b: Triple): Triple => [a[0]-b[0],a[1]-b[1],a[2]-b[2]];
function direction(d: Triple,i: number): Triple {
  const n = hypot(...d);
  if (!Number.isFinite(n) || n <= CLOSE || hypot(d[0],d[2])/n <= CLOSE) {
    throw new Error(`sweep station ${i}: reversal or vertical direction`);
  }
  return [d[0]/n,d[1]/n,d[2]/n];
}
export function upFrames(path: number[], closed: boolean, cap: number): SweepFrame[] {
  const p: Triple[] = [];
  for (let i=0; i<path.length; i+=3) {
    const q: Triple = [path[i],path[i+1],path[i+2]];
    if (!p.length || hypot(...difference(q,p.at(-1)!)) > CLOSE) p.push(q);
    if (p.length > cap+1) blueprintLimit('sweep exceeds maxSegments');
  }
  if (closed && p.length > 1 && hypot(...difference(p[0],p.at(-1)!)) <= CLOSE) p.pop();
  if (p.length < (closed ? 3 : 2)) throw new Error('sweep: too few distinct stations');
  const steps = p.length-(closed ? 0 : 1);
  if (steps > cap) blueprintLimit('sweep exceeds maxSegments');
  const spans = Array.from({ length:steps }, (_,i) => direction(difference(p[(i+1)%p.length],p[i]),i));
  return p.map((q,i) => {
    const a = spans.at(i-1)!, b = spans[i];
    const T = !closed && !i ? b : !b ? a : direction([a[0]+b[0],a[1]+b[1],a[2]+b[2]],i);
    const h = hypot(T[0],T[2]);
    const R: Triple = [T[2]/h,0,-T[0]/h];
    const U: Triple = [T[1]*R[2],h,-T[1]*R[0]];
    return { q,T,R,U,direction:b };
  });
}
