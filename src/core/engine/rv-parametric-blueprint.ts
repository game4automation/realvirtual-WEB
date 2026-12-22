// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Data-only geometry boundary. Family-local mm, glTF axes (Y up), intrinsic XYZ degrees. */
import type { BufferGeometry, Material, Object3D, Texture } from 'three';
import { isReleased } from '../rv-release-gate';
import { parseGlbChunks } from '../persistence/rv-glb-chunks';
import { blueprintLimit, buildContour, closedCount, safeCount, upFrames, type BlueprintContour, type SweepFrame } from './rv-blueprint-contour';
import { parseSnapName } from '../connect/snap-name-parser';
import { blueprintLabelLayout, blueprintLabelVersions, dataMatrixSymbol, type BlueprintLabel } from './rv-blueprint-label-contract';
export type { BlueprintLabel } from './rv-blueprint-label-contract';

export type BlueprintVec3 = [number, number, number];
export interface BlueprintPart {
  name: string;
  parent?: string;
  pivotMm?: BlueprintVec3;
  positionMm: BlueprintVec3;
  rotationDeg?: BlueprintVec3;
  material?: string;
  role?: 'visual' | 'collider' | 'snap';
  labels?: BlueprintLabel[];
  /** signal is a slot label, never a stored signal reference or signal name. */
  lamp?: { signal: string; onMaterial: string };
}

/** Cylinder dimensions are diameters and height; sphere dimensions are diameter (all mm). */
export type BlueprintOp =
  | { op: 'box'; into: string; dimsMm: { x: number; y: number; z: number }; segments?: number }
  | { op: 'cylinder'; into: string; dimsMm: { bottomDiameter: number; topDiameter: number; height: number }; segments?: number }
  | { op: 'sphere'; into: string; dimsMm: { diameter: number }; segments?: number }
  | { op: 'shape'; id: string; outline: string; holes?: string[]; bulges?: string; holeBulges?: string[]; cornerRadiusMm?: number }
  | { op: 'offset'; id: string; path: string; bulges?: string; delta: number; closed?: boolean; joinType?: 'round' | 'square' | 'miter'; endType?: 'round' | 'butt' }
  | ({ op: 'extrude'; into: string; shape: string; scaleTop?: number | [number,number]; bevelMm?: number; chamferMm?: number }
    & ({ depthMm: number; height?: number } | { height: number; depthMm?: number }))
  | { op: 'lathe'; into: string; profile: string; segments?: number; angleDeg?: number }
  | { op: 'revolve'; into: string; profile: string; circularSegments?: number; revolveDegrees?: number }
  | { op: 'sweep'; into: string; shape: string; path: string; closed?: boolean; frame?: 'up' | 'frenet' }
  | { op: 'rawMesh'; into: string; positions: string; indices: string }
  | { op: 'transform'; target: string; positionMm?: BlueprintVec3; rotationDeg?: BlueprintVec3; scale?: BlueprintVec3 }
  | { op: 'mirror'; target: string; axis: 'x' | 'y' | 'z' }
  /** count additional copies, named target_0 .. target_(count-1); original remains. */
  | { op: 'arrayLinear'; target: string; count: number; stepMm: BlueprintVec3 }
  | { op: 'arrayCircular'; target: string; count: number; axis: 'x' | 'y' | 'z'; angleDeg: number }
  | { op: 'merge'; into: string; from: string[] }
  | { op: 'creaseAngle'; target: string; deg: number };

export interface Blueprint { version: 1; parts: BlueprintPart[]; ops: BlueprintOp[]; data?: Record<string, number[]> }
export interface BlueprintLimits {
  maxParts: number; maxOps: number; maxDataNumbers: number; maxContourPoints: number; maxSegmentPairTests: number;
  maxArrayCount: number; maxSegments: number; maxStringLength: number;
  maxVertices: number; maxIntermediateVertices: number; maxMemoryBytes: number;
  /**
   * plan-2429: vertices of a `Runtime: Three` result as drawn after the bake
   * (shared geometry counted per mesh); `maxVertices` stays the bound of the
   * UNIQUE vertices. 1 000 000 from the Phase-0.3 measurement (610 560 baked in 231 ms).
   */
  maxExpandedVertices: number;
  maxLabelsPerPart: number; maxLabels: number; maxLabelValueLength: number;
  minLabelSizeMm: number; maxLabelSizeMm: number;
  maxLabelTexturePixels: number; maxTexturePixels: number;
}
export const DEFAULT_BLUEPRINT_LIMITS: Readonly<BlueprintLimits> = Object.freeze({
  maxParts: 256, maxOps: 512, maxDataNumbers: 200_000, maxContourPoints: 2048, maxSegmentPairTests: 262_144,
  maxArrayCount: 256, maxSegments: 512, maxStringLength: 256,
  maxVertices: 60_000, maxIntermediateVertices: 2_000_000, maxMemoryBytes: 64 * 1024 * 1024,
  maxExpandedVertices: 1_000_000,
  maxLabelsPerPart: 8, maxLabels: 256, maxLabelValueLength: 256,
  minLabelSizeMm: 1, maxLabelSizeMm: 1000,
  maxLabelTexturePixels: 262_144, maxTexturePixels: 4_194_304,
});
export type BlueprintErrorCode = 'blueprint-invalid' | 'blueprint-limit' | 'blueprint-unavailable'
  | 'blueprint-execution-failed' | 'parametric-material-undeclared';
export type BlueprintValidationResult = { blueprint: Blueprint; estimate: BlueprintEstimate } | { error: { code: BlueprintErrorCode; message: string } };

/** Array descendants receive stable names too; geometry children are deliberately not reference targets. */
export function blueprintNodes(bp: Blueprint): BlueprintPart[] {
  const nodes = bp.parts.map(p => ({ ...p }));
  for (const op of bp.ops) {
    if (op.op !== 'arrayLinear' && op.op !== 'arrayCircular') continue;
    const source = blueprintSubtree(nodes, op.target);
    for (let i = 0; i < op.count; i++) for (const p of source) {
      nodes.push({ ...p, name: `${p.name}_${i}`,
        parent: p.name === op.target ? p.parent : `${p.parent}_${i}` });
    }
  }
  return nodes;
}
export function blueprintSubtree(nodes: readonly BlueprintPart[], target: string): BlueprintPart[] {
  const names = new Set([target]);
  for (let pass = 0; pass < nodes.length; pass++) {
    let changed = false;
    for (const p of nodes) if (p.parent && names.has(p.parent) && !names.has(p.name)) { names.add(p.name); changed = true; }
    if (!changed) break;
  }
  return nodes.filter(p => names.has(p.name));
}

export interface BlueprintAllocation {
  vertices: number;
  intermediate: number;
  bytes: number;
  js: number;
  contour?: BlueprintContour;
  frames?: SweepFrame[];
  steps?: number;
  pathPoints?: number;
}
export interface BlueprintEstimate {
  allocations: number[];
  operations: BlueprintAllocation[];
  vertices: number;
  intermediateVertices: number;
  memoryBytes: number;
  bufferBytes: number;
  jsNumbers: number;
  labelCount: number;
  texturePixels: number;
}

export const SHAPE_GATE = 'parametric.shapeOps';
// F9: the generated root carries its own classification across page loads.
// GLBs predating the marker only contain legacy operations.
export function canUseParametricCache(bytes: ArrayBuffer, usesBlueprint?: boolean): boolean {
  if (usesBlueprint === false || isReleased(SHAPE_GATE)) return true;
  const { scene = 0, scenes, nodes } = parseGlbChunks(bytes).json as {
    scene?: number;
    scenes?: { nodes?: number[]; extras?: Record<string,unknown> }[];
    nodes?: { extras?: Record<string,unknown> }[];
  };
  const root = scenes?.[scene];
  return !root?.extras?.[BLUEPRINT_SHAPE_MARKER] &&
    !root?.nodes?.some(i => nodes?.[i]?.extras?.[BLUEPRINT_SHAPE_MARKER]);
}
export function usesShapeOptions(op: BlueprintOp): boolean {
  switch (op.op) {
    case 'shape': return op.bulges !== undefined || op.holeBulges !== undefined || op.cornerRadiusMm !== undefined;
    case 'extrude': return op.height !== undefined || op.scaleTop !== undefined;
    case 'sweep': return op.frame !== undefined;
    case 'offset': case 'revolve': return true;
    default: return false;
  }
}

// Assembly revalidates the generator result, then spreads it to rebind parts.
// Follow the copied data object across those calls. Compare the validated values
// before reuse so edits, new operands or tighter limits cannot inherit a pass.
interface PreparedContours { signature: string; contours: Map<string,BlueprintContour> }
const prepared = new WeakMap<object,PreparedContours>();
function preparation(bp: Blueprint, lim: BlueprintLimits, source?: object): Map<string,BlueprintContour> {
  const result = new Map<string,BlueprintContour>();
  const data = bp.data;
  if (!data || !bp.ops.some(usesShapeOptions)) return result;
  const signature = JSON.stringify([lim.maxSegments,lim.maxContourPoints,lim.maxSegmentPairTests,bp.ops,data]);
  const prior = prepared.get(source ?? data);
  const entry = prior?.signature === signature ? prior : { signature,contours:result };
  prepared.set(data,entry);
  return entry.contours;
}

/** A partial turn sweeps a filled radius/Y section. A two-point generator
 * bounds a cone or frustum against the axis. Further closed rings are holes. */
function revolveContour(profile: number[], lim: BlueprintLimits): BlueprintContour {
  if (profile.length === 4) {
    const [r0,y0,r1,y1] = profile;
    profile = [...(r0 ? [0,y0] : []),r0,y0,r1,y1,...(r1 ? [0,y1] : [])];
  }
  const data: Record<string,number[]> = {};
  const holes: string[] = [];
  let start = 0;
  for (let i=6; i<profile.length-2; i+=2) {
    if (profile[i] !== profile[start] || profile[i+1] !== profile[start+1]) continue;
    data[String(start)] = profile.slice(start,i);
    start = i+2;
    holes.push(String(start));
    i = start+4;
  }
  data[String(start)] = start ? profile.slice(start) : profile;
  return buildContour({op:'shape',id:'profile',outline:'0',holes},data,lim);
}

/** Called on schema-checked data. No Three.js imports or mesh allocations. */
export function estimateBlueprint(bp: Blueprint, lim: BlueprintLimits = DEFAULT_BLUEPRINT_LIMITS, source?: object): BlueprintEstimate {
  const sizes = new Map(bp.parts.map(p => [p.name, 0]));
  const nodes = bp.parts.map(p => ({ ...p }));
  const sampled = preparation(bp,lim,source);
  const required = new Set<string>();
  const legacy = new Set<string>();
  for (const op of bp.ops) if (op.op === 'extrude' || op.op === 'sweep') {
    (usesShapeOptions(op) ? required : legacy).add(op.shape);
  }
  const contours = new Map<string,{ modern:boolean; points:number; holes:number; contour?:BlueprintContour }>();
  let intermediateVertices = 0, bufferBytes = 0, jsNumbers = 0, scratch = 0;
  let hasEndCuts = false;
  function estimateOp(op: BlueprintOp): BlueprintAllocation {
    let allocation = 0, added = 0, bytes = 0, js = 0;
    let contour: BlueprintContour | undefined, frames: SweepFrame[] | undefined, steps: number | undefined, pathPoints: number | undefined;
    switch (op.op) {
      case 'shape': case 'offset': {
        const modern = usesShapeOptions(op);
        if (!bp.data) throw Error(`${op.op} ${op.id}: missing data`);
        const keys = op.op === 'shape' ? [op.outline,...(op.holes ?? [])] : [op.path];
        const points = keys.reduce((n,k) => {
          const values = bp.data![k];
          if (!values || values.length%2) throw Error(`${op.op} ${op.id}: invalid point data "${k}"`);
          return safeCount(n+values.length/2);
        },0);
        if (!modern && (!required.has(op.id) || legacy.has(op.id))) {
          if (points > lim.maxContourPoints) blueprintLimit('shape exceeds maxContourPoints');
          scratch += points*256;
        }
        if (modern || required.has(op.id)) {
          contour = sampled.get(op.id) ?? buildContour(op,bp.data!,lim);
          sampled.set(op.id,contour);
          bytes = 16*contour.points+4*contour.holes.length;
          // Analytic spans, interval sweep, trimmed rails, samples and intersection scratch.
          scratch += 1024*(points+contour.points);
        }
        contours.set(op.id,{ modern,points,holes:keys.length-1,contour });
        break;
      }
      case 'box': added = 36; allocation = added * 2; break;
      case 'cylinder': added = 12 * (op.segments ?? 32); allocation = added * 2; break;
      case 'sphere': { const s = op.segments ?? 32; added = 6 * s * Math.max(4, Math.round(s / 2)); allocation = added * 2; break; }
      case 'extrude': case 'sweep': {
        const def = contours.get(op.shape)!;
        if (def.modern || usesShapeOptions(op)) contour = def.contour;
        const n = contour?.points ?? def.points, h = contour?.holes.length ?? def.holes;
        const c = safeCount(n+2*h-2);
        if (op.op === 'sweep' && op.frame !== 'up') {
          const path = bp.data![op.path];
          const count = contour ? closedCount(path,3,!!op.closed) : path.length/3;
          if (count < (op.closed ? 3 : 2)) throw Error('sweep needs more stations');
          if (count > lim.maxContourPoints) blueprintLimit('sweep exceeds maxContourPoints');
          pathPoints = count;
          steps = safeCount(frenetSteps(count,!!op.closed));
          if (steps > lim.maxSegments) blueprintLimit('sweep steps exceed maxSegments');
          const sides = safeCount(6*n*steps);
          if (!contour) {
            // D13: legacy Frenet reserves the extrusion and one closed-loop side copy.
            added = sides+(op.closed ? 0 : 6*c);
            allocation = sides+6*c+(op.closed ? sides : 0);
            break;
          }
          // Three stages all rings and emits both caps even on a loop.
          // Keeping only the side group then copies each attribute twice
          // (typed slice, followed by the Float32BufferAttribute constructor).
          const rings = safeCount(n*(steps+1));
          const extruded = safeCount(sides+6*c);
          added = op.closed ? sides : extruded;
          const buffers = safeCount(extruded+(op.closed ? 2*sides : 0));
          allocation = safeCount(rings+buffers);
          bytes = 32*buffers;
          js = 3*rings+5*extruded+2*n+h+6*c;
          scratch += n*256+(steps+1)*512;
          break;
        }
        const bevel = op.op === 'extrude' ? op.bevelMm ? 3 : op.chamferMm ? 1 : 0 : 0;
        if (!contour && op.op === 'extrude') {
          added = allocation = safeCount(6*c+6*n*(1+2*bevel));
          break;
        }
        const closed = op.op === 'sweep' && op.closed;
        if (op.op === 'sweep') frames = upFrames(bp.data![op.path],!!closed,lim.maxSegments);
        if (frames && frames.length > lim.maxContourPoints) blueprintLimit('sweep exceeds maxContourPoints');
        const layers = frames?.length ?? 2+2*bevel;
        const rings = safeCount(n*layers);
        added = safeCount(6*n*(layers-(closed ? 0 : 1))+(closed ? 0 : 6*c));
        allocation = rings+added;
        if (contour && !bevel) {
          bytes = 24*rings+32*added;
          js = closed ? 0 : 3*c;
        } else {
          bytes = 32*added;
          js = 3*rings+5*added+2*n+h+6*c;
        }
        scratch += n*256+(frames?.length ?? 0)*512;
        break;
      }
      case 'revolve': {
        const profile = bp.data![op.profile], m = profile.length/2;
        const degrees = op.revolveDegrees ?? 360;
        steps = Math.max(1,Math.ceil((op.circularSegments ?? 32)*degrees/360));
        if (degrees < 360) {
          hasEndCuts = true;
          contour = revolveContour(profile,lim);
          const { points:n,holes,xy } = contour;
          const caps = safeCount(n+2*holes.length-2);
          const rings = safeCount(n*(steps+1));
          // Each non-axis point contributes one triangle on either adjacent edge.
          let radial = 0;
          for (let i=0; i<n; i++) if (xy[2*i]) radial++;
          added = safeCount(6*(steps*radial+caps));
          allocation = rings+added;
          // Position, normal, UV and one byte identifying the final cut.
          bytes = xy.byteLength+holes.byteLength+24*rings+33*added;
          js = 3*caps+(holes.length ? profile.length : 0);
          scratch += 1024*(m+n)+256*n;
          break;
        }
        const indexed = safeCount(m*(steps+1));
        added = safeCount(6*steps*(m-1));
        allocation = indexed+added;
        bytes = 32*allocation+4*added;
        js = 8*indexed+added+3*m;
        break;
      }
      case 'lathe': added = 6 * (op.segments ?? 32) * (bp.data![op.profile].length / 2 - 1); allocation = added * 2; break;
      case 'rawMesh':
        added = bp.data![op.indices].length;
        allocation = added*2+bp.data![op.positions].length/3;
        break;
      case 'merge': {
        const sum = op.from.reduce((n, name) => safeCount(n + sizes.get(name)!), 0);
        allocation = sum + sizes.get(op.into)!;
        for (const name of op.from) sizes.set(name, 0);
        sizes.set(op.into, sizes.get(op.into)! + sum);
        break;
      }
      case 'creaseAngle': allocation = sizes.get(op.target)! * 2; break;
      case 'arrayLinear': case 'arrayCircular': {
        const source = blueprintSubtree(nodes, op.target);
        const sum = source.reduce((n, p) => safeCount(n + sizes.get(p.name)!), 0);
        allocation = safeCount(sum * op.count);
        for (let i = 0; i < op.count; i++) for (const p of source) {
          const name = `${p.name}_${i}`;
          nodes.push({ ...p, name, parent: p.name === op.target ? p.parent : `${p.parent}_${i}` });
          sizes.set(name, sizes.get(p.name)!);
        }
        break;
      }
    }
    if ('into' in op && op.op !== 'merge') sizes.set(op.into,safeCount(sizes.get(op.into)!+added));
    if (!bytes) {
      const copies = op.op === 'merge' || op.op === 'creaseAngle' || op.op === 'arrayLinear' || op.op === 'arrayCircular';
      bytes = (hasEndCuts && copies ? 33 : 32)*allocation;
    }
    intermediateVertices = safeCount(intermediateVertices+safeCount(allocation));
    bufferBytes = safeCount(bufferBytes+safeCount(bytes));
    jsNumbers = safeCount(jsNumbers+safeCount(js));
    if (safeCount(bufferBytes+8*jsNumbers+safeCount(scratch)) > lim.maxMemoryBytes) blueprintLimit('estimated allocations exceed maxMemoryBytes');
    return { vertices:added, intermediate:allocation, bytes, js, contour, frames, steps, pathPoints };
  }
  const operations = bp.ops.map((op,index) => {
    try {
      return estimateOp(op);
    } catch (error) {
      const e = error as Error & { code?: string };
      const name = 'id' in op ? `${op.op} ${op.id}` : op.op;
      throw Object.assign(new Error(`blueprint.ops[${index}] (${name}): ${e.message}`), { code:e.code });
    }
  });
  const labels = nodes.flatMap(p => p.labels ?? []);
  const texturePixels = labels.reduce((n,label) => safeCount(n+blueprintLabelLayout(label).pixels),0);
  const vertices = safeCount([...sizes.values()].reduce((a,b) => safeCount(a+b),0)+labels.length*6);
  // One final combine per part. Retain the conservative allowance for legacy
  // attribute copies, Three.js objects and normal scratch alongside B + 8J.
  intermediateVertices = safeCount(intermediateVertices+vertices);
  bufferBytes = safeCount(bufferBytes+(hasEndCuts ? 33 : 32)*vertices);
  const dataNumbers = Object.values(bp.data ?? {}).reduce((n,v) => safeCount(n+v.length),0);
  const memoryBytes = safeCount(Math.max(intermediateVertices*160,bufferBytes+8*jsNumbers)
    +dataNumbers*32+nodes.length*8192+bp.ops.length*256+scratch+texturePixels*4);
  return { operations, allocations:operations.map(o => o.intermediate), vertices, intermediateVertices,
    labelCount:labels.length, texturePixels, memoryBytes, bufferBytes, jsNumbers };
}
function frenetSteps(count: number, closed: boolean): number {
  return (count - (closed ? 0 : 1)) * 8;
}
export function sweepSteps(path: readonly number[], closed = false): number {
  return frenetSteps(path.length / 3, closed);
}

/** Pure, throw-free validation and copying. protectedNames carry components or external children. */
export function validateBlueprint(raw: unknown, limits: Partial<BlueprintLimits> = {}, protectedNames: readonly string[] = []): BlueprintValidationResult {
  let where = 'blueprint';
  const invalid = (message: string): never => { throw { code: 'blueprint-invalid', message: `${where}: ${message}` }; };
  const limit = (message: string): never => { throw { code: 'blueprint-limit', message: `${where}: ${message}` }; };
  try {
    const lim = { ...DEFAULT_BLUEPRINT_LIMITS, ...limits };
    for (const [key, value] of Object.entries(lim)) if (!Number.isSafeInteger(value) || value < 0) invalid(`invalid limit ${key}`);
    const object = (v: unknown, keys: readonly string[]): Record<string, unknown> => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return invalid('expected an object');
      for (const key of Object.keys(v)) if (!keys.includes(key)) invalid(`unknown key "${key}"`);
      return v as Record<string, unknown>;
    };
    const string = (v: unknown): string => {
      if (typeof v !== 'string' || !v.length) return invalid('expected a non-empty string');
      if (v.length > lim.maxStringLength) limit('string exceeds maxStringLength');
      return v;
    };
    const name = (v: unknown): string => {
      const s = string(v);
      if (/[/#]/.test(s) || ['_Children', '_Generated', '__proto__', 'constructor', 'prototype'].includes(s)) invalid(`invalid stable name "${s}"`);
      return s;
    };
    const number = (v: unknown): number => {
      if (typeof v !== 'number' || !Number.isFinite(v)) return invalid('expected a finite number');
      return Object.is(v, -0) ? 0 : v;
    };
    const positive = (v: unknown, zero = false): number => {
      const n = number(v);
      if (zero ? n < 0 : n <= 0) invalid(`expected ${zero ? 'non-negative' : 'positive'} dimension`);
      return n;
    };
    const vector = (v: unknown): BlueprintVec3 => {
      if (!Array.isArray(v) || v.length !== 3) return invalid('expected [x, y, z]');
      return [number(v[0]), number(v[1]), number(v[2])];
    };
    const axis = (v: unknown): 'x' | 'y' | 'z' => {
      if (v !== 'x' && v !== 'y' && v !== 'z') return invalid('axis must be x, y or z');
      return v;
    };
    const segments = (v: unknown): number => {
      const n = number(v);
      if (!Number.isSafeInteger(n) || n < 3) invalid('segments must be an integer >= 3');
      if (n > lim.maxSegments) limit('segments exceed maxSegments');
      return n;
    };
    const bp = object(raw, ['version', 'parts', 'ops', 'data']);
    if (bp.version !== 1) invalid('version must be 1');
    if (!Array.isArray(bp.parts) || !Array.isArray(bp.ops)) return invalid('parts and ops must be arrays');
    if (bp.parts.length > lim.maxParts) limit('parts exceed maxParts');
    if (bp.ops.length > lim.maxOps) limit('ops exceed maxOps');
    const data: Record<string, number[]> = Object.create(null);
    let dataNumbers = 0;
    if (bp.data !== undefined) {
      if (!bp.data || typeof bp.data !== 'object' || Array.isArray(bp.data)) return invalid('data must be an object');
      for (const [key, values] of Object.entries(bp.data)) {
        where = `blueprint.data.${key}`;
        string(key);
        if (!Array.isArray(values)) return invalid('expected an array');
        dataNumbers = safeCount(dataNumbers+values.length);
        if (dataNumbers > lim.maxDataNumbers) limit('data numbers exceed maxDataNumbers');
        data[key] = Array.from(values, number);
      }
    }
    const parts = bp.parts.map((value, i): BlueprintPart => {
      where = `blueprint.parts[${i}]`;
      const p = object(value, ['name', 'parent', 'pivotMm', 'positionMm', 'rotationDeg', 'material', 'role', 'labels', 'lamp']);
      const part: BlueprintPart = { name: name(p.name), positionMm: vector(p.positionMm) };
      where += ` ("${part.name}")`;
      if (p.parent !== undefined) part.parent = name(p.parent);
      if (p.pivotMm !== undefined) part.pivotMm = vector(p.pivotMm);
      if (p.rotationDeg !== undefined) part.rotationDeg = vector(p.rotationDeg);
      if (p.material !== undefined) part.material = string(p.material);
      if (p.role !== undefined) {
        if (!['visual', 'collider', 'snap'].includes(p.role as string)) invalid('role must be visual, collider or snap');
        part.role = p.role as BlueprintPart['role'];
      }
      if (part.role === 'snap' && !parseSnapName(part.name)) invalid('snap name must follow Snap-<AXIS><FLOW>-<TYPEID>');
      if (p.labels !== undefined) {
        if (!Array.isArray(p.labels)) return invalid('labels must be an array');
        if (p.labels.length > lim.maxLabelsPerPart) limit('labels exceed maxLabelsPerPart');
        part.labels = p.labels.map((raw): BlueprintLabel => {
          const label = object(raw, ['face', 'kind', 'value', 'sizeMm']);
          if (!['+x','-x','+y','-y','+z','-z'].includes(label.face as string)) invalid('invalid label face');
          if (!['text','barcode','datamatrix'].includes(label.kind as string)) invalid('invalid label kind');
          if (typeof label.value !== 'string' || !label.value.length) return invalid('label value must be non-empty');
          if (label.value.length > lim.maxLabelValueLength) limit('label value exceeds maxLabelValueLength');
          if (label.kind !== 'text' && /[^\x20-\x7e]/.test(label.value)) invalid('encoded labels require printable ASCII');
          const sizeMm = positive(label.sizeMm);
          if (sizeMm < lim.minLabelSizeMm || sizeMm > lim.maxLabelSizeMm) limit('sizeMm outside label size limits');
          if (label.kind === 'datamatrix' && !dataMatrixSymbol(label.value)) limit('DataMatrix exceeds supported 26x26 capacity');
          const out = { face: label.face, kind: label.kind, value: label.value, sizeMm } as BlueprintLabel;
          if (blueprintLabelLayout(out).pixels > lim.maxLabelTexturePixels) limit('label exceeds maxLabelTexturePixels');
          return out;
        });
      }
      if (p.lamp !== undefined) {
        const lamp = object(p.lamp, ['signal', 'onMaterial']);
        part.lamp = { signal: string(lamp.signal), onMaterial: string(lamp.onMaterial) };
      }
      if ((part.labels?.length || part.lamp) && part.role && part.role !== 'visual') invalid('labels and Lamp require a visual part');
      return part;
    });
    const nodes = [...parts];
    const byName = new Map(parts.map(p => [p.name, p]));
    if (byName.size !== parts.length) invalid('duplicate part name');
    for (const part of parts) {
      where = `blueprint part "${part.name}"`;
      const seen = new Set<string>();
      let current = part;
      while (current.parent !== undefined) {
        if (seen.has(current.name)) invalid('cycle in parents');
        seen.add(current.name);
        const parent = byName.get(current.parent);
        if (!parent) return invalid(`unknown parent "${current.parent}"`);
        current = parent;
        if (seen.size > 16) invalid('parent chain exceeds 16 hops');
      }
    }
    const shapes = new Set<string>();
    const points = (v: unknown, stride: number, minimum: number): string => {
      const key = string(v), values = data[key];
      if (!values || values.length < stride * minimum || values.length % stride) invalid(`invalid point data "${key}"`);
      if (values.length / stride > lim.maxContourPoints) limit(`contour "${key}" exceeds maxContourPoints`);
      return key;
    };
    const target = (v: unknown): string => {
      const key = name(v);
      if (!byName.has(key)) invalid(`unknown part "${key}" (requires a stable name defined before this op)`);
      return key;
    };
    const shapeRef = (v: unknown): string => {
      const key = name(v);
      if (!shapes.has(key)) invalid(`shape "${key}" must be defined before use`);
      return key;
    };
    const ops = bp.ops.map((value, i): BlueprintOp => {
      where = `blueprint.ops[${i}]`;
      if (!value || typeof value !== 'object') return invalid('expected an op');
      const kind = (value as Record<string, unknown>).op;
      if (usesShapeOptions(value as BlueprintOp) && !isReleased(SHAPE_GATE)) invalid(`requires ${SHAPE_GATE}`);
      if (kind === 'box' || kind === 'cylinder' || kind === 'sphere') {
        const o = object(value, ['op', 'into', 'dimsMm', 'segments']);
        const into = target(o.into);
        const d = object(o.dimsMm, kind === 'box' ? ['x','y','z'] : kind === 'cylinder' ? ['bottomDiameter','topDiameter','height'] : ['diameter']);
        const dimsMm = kind === 'box' ? { x: positive(d.x), y: positive(d.y), z: positive(d.z) }
          : kind === 'cylinder' ? { bottomDiameter: positive(d.bottomDiameter), topDiameter: positive(d.topDiameter, true), height: positive(d.height) }
          : { diameter: positive(d.diameter) };
        const seg = o.segments === undefined ? (kind === 'box' ? undefined : segments(32)) : segments(o.segments);
        return { op: kind, into, dimsMm, ...(seg === undefined ? {} : { segments: seg }) } as BlueprintOp;
      }
      if (kind === 'shape' || kind === 'offset') {
        const o = object(value, kind === 'shape' ? ['op','id','outline','holes','bulges','holeBulges','cornerRadiusMm']
          : ['op','id','path','bulges','delta','closed','joinType','endType']);
        const id = name(o.id);
        if (shapes.has(id)) invalid(`duplicate shape id "${id}"`);
        shapes.add(id);
        const bulges = o.bulges === undefined ? {} : { bulges:string(o.bulges) };
        if (kind === 'offset') {
          if (o.closed !== undefined && typeof o.closed !== 'boolean') invalid('closed must be boolean');
          const joinType = o.joinType === undefined ? 'round' : o.joinType;
          if (joinType !== 'round' && joinType !== 'square' && joinType !== 'miter') return invalid('invalid joinType');
          const endType = o.endType;
          if (endType !== undefined && (o.closed || (endType !== 'butt' && endType !== 'round'))) return invalid('invalid endType');
          return { op:kind,id,path:string(o.path),delta:positive(o.delta),...bulges,closed:!!o.closed,joinType,
            ...(endType === undefined ? {} : { endType }) };
        }
        const ring = (k: unknown) => {
          const key = string(k), xy = data[key];
          if (!xy || xy.length < 6 || xy.length%2) invalid(`invalid point data "${key}"`);
          return key;
        };
        const list = (v: unknown) => {
          if (!Array.isArray(v)) return invalid('expected an array of contour keys');
          if (v.length > lim.maxContourPoints) limit('holes exceed maxContourPoints');
          return v;
        };
        const holes = o.holes === undefined ? undefined : list(o.holes).map(ring);
        return { op:kind,id,outline:ring(o.outline),...bulges,...(holes ? { holes } : {}),
          ...(o.holeBulges === undefined ? {} : { holeBulges:list(o.holeBulges).map(string) }),
          ...(o.cornerRadiusMm === undefined ? {} : { cornerRadiusMm:positive(o.cornerRadiusMm,true) }) };
      }
      if (kind === 'extrude') {
        const o = object(value, ['op','into','shape','depthMm','height','scaleTop','bevelMm','chamferMm']);
        if (o.bevelMm && o.chamferMm) invalid('choose bevelMm or chamferMm');
        if (o.height !== undefined && o.depthMm !== undefined && o.height !== o.depthMm) invalid('height conflicts with depthMm');
        const factor = (v: unknown) => {
          const n = positive(v);
          if (n > 4 || (n !== 1 && (o.bevelMm || o.chamferMm))) invalid('invalid scaleTop or incompatible bevel/chamfer');
          return n;
        };
        let scaleTop: number | [number,number] | undefined;
        if (Array.isArray(o.scaleTop)) {
          if (o.scaleTop.length !== 2) invalid('scaleTop must be a scalar or [x,z]');
          scaleTop = [factor(o.scaleTop[0]),factor(o.scaleTop[1])];
        } else if (o.scaleTop !== undefined) scaleTop = factor(o.scaleTop);
        return { op:kind,into:target(o.into),shape:shapeRef(o.shape),
          ...(o.height === undefined ? { depthMm:positive(o.depthMm) } : { height:positive(o.height) }),
          ...(scaleTop === undefined ? {} : { scaleTop }),
          ...(o.bevelMm === undefined ? {} : { bevelMm:positive(o.bevelMm,true) }),
          ...(o.chamferMm === undefined ? {} : { chamferMm:positive(o.chamferMm,true) }) };
      }
      if (kind === 'revolve') {
        const o = object(value,['op','into','profile','circularSegments','revolveDegrees']);
        const profile = points(o.profile,2,2);
        if (data[profile].some((v,j) => j%2 === 0 && v < 0)) invalid('revolve radii must be non-negative');
        const revolveDegrees = o.revolveDegrees === undefined ? 360 : positive(o.revolveDegrees);
        if (revolveDegrees > 360) invalid('revolveDegrees must be <= 360');
        return { op:kind,into:target(o.into),profile,revolveDegrees,circularSegments:segments(o.circularSegments === undefined ? 32 : o.circularSegments) };
      }
      if (kind === 'lathe') {
        const o = object(value, ['op','into','profile','segments','angleDeg']);
        const profile = points(o.profile, 2, 2);
        if (data[profile].some((v, j) => j % 2 === 0 && v < 0)) invalid('lathe profile radii must be non-negative');
        const angleDeg = o.angleDeg === undefined ? 360 : positive(o.angleDeg);
        if (angleDeg > 360) invalid('lathe angleDeg must be <= 360');
        return { op: kind, into: target(o.into), profile, segments: segments(o.segments ?? 32), angleDeg };
      }
      if (kind === 'sweep') {
        const o = object(value, ['op','into','shape','path','closed','frame']);
        const path = string(o.path);
        if (!data[path] || data[path].length < 6 || data[path].length%3) invalid('invalid sweep point data');
        if (o.closed !== undefined && typeof o.closed !== 'boolean') invalid('closed must be boolean');
        if (o.closed && data[path].length < 9) invalid('a closed sweep needs at least three path points');
        const frame = o.frame;
        if (frame !== undefined && frame !== 'up' && frame !== 'frenet') return invalid('unknown sweep frame');
        return { op: kind, into: target(o.into), shape: shapeRef(o.shape), path, ...(frame === undefined ? {} : { frame }), ...(o.closed === undefined ? {} : { closed: o.closed as boolean }) };
      }
      if (kind === 'rawMesh') {
        const o = object(value, ['op','into','positions','indices']);
        const positions = string(o.positions), indices = string(o.indices);
        const p = data[positions], ix = data[indices];
        if (!p || p.length < 9 || p.length % 3 || !ix || !ix.length || ix.length % 3) invalid('rawMesh requires xyz positions and triangle indices');
        if (ix.some(n => !Number.isSafeInteger(n) || n < 0 || n >= p.length / 3)) invalid('rawMesh index outside positions');
        return { op: kind, into: target(o.into), positions, indices };
      }
      if (kind === 'transform') {
        const o = object(value, ['op','target','positionMm','rotationDeg','scale']);
        const out: Extract<BlueprintOp, { op: 'transform' }> = { op: kind, target: target(o.target) };
        for (const key of ['positionMm','rotationDeg','scale'] as const) if (o[key] !== undefined) out[key] = vector(o[key]);
        if (out.scale?.some(n => n === 0)) invalid('transform scale must be non-zero');
        return out;
      }
      if (kind === 'mirror') {
        const o = object(value, ['op','target','axis']);
        return { op: kind, target: target(o.target), axis: axis(o.axis) };
      }
      if (kind === 'creaseAngle') {
        const o = object(value, ['op','target','deg']);
        const deg = positive(o.deg, true);
        if (deg > 180) invalid('creaseAngle deg must be <= 180');
        return { op: kind, target: target(o.target), deg };
      }
      if (kind === 'merge') {
        const o = object(value, ['op','into','from']);
        if (!Array.isArray(o.from) || !o.from.length) return invalid('merge from must be a non-empty array');
        const into = target(o.into), from = o.from.map(target);
        if (new Set(from).size !== from.length || from.includes(into)) invalid('merge sources must be unique and exclude into');
        for (const key of [into, ...from]) {
          const p = byName.get(key)!;
          if (p.role || p.lamp || p.labels?.length || protectedNames.includes(key) || nodes.some(n => n.parent === key)) invalid(`merge across functional part "${key}" carrying component/role/children is refused`);
        }
        return { op: kind, into, from };
      }
      if (kind === 'arrayLinear' || kind === 'arrayCircular') {
        const o = object(value, kind === 'arrayLinear' ? ['op','target','count','stepMm'] : ['op','target','count','axis','angleDeg']);
        const key = target(o.target), count = number(o.count);
        if (!Number.isSafeInteger(count) || count < 1) invalid('array count must be a positive integer');
        if (count > lim.maxArrayCount) limit('array count exceeds maxArrayCount');
        const source = blueprintSubtree(nodes, key);
        if (source.some(p => p.role === 'snap' || parseSnapName(p.name))) {
          invalid(`array of "${key}" contains Snap-* ports; copy suffixes would change their snap type`);
        }
        if (safeCount(nodes.length + safeCount(source.length * count)) > lim.maxParts) limit('array generated parts exceed maxParts');
        for (let j = 0; j < count; j++) for (const p of source) {
          const copy = { ...p, name: name(`${p.name}_${j}`), parent: p.name === key ? p.parent : `${p.parent}_${j}` };
          if (byName.has(copy.name)) invalid(`generated stable name "${copy.name}" collides with a declared part or copy`);
          nodes.push(copy); byName.set(copy.name, copy);
        }
        return kind === 'arrayLinear' ? { op: kind, target: key, count, stepMm: vector(o.stepMm) }
          : { op: kind, target: key, count, axis: axis(o.axis), angleDeg: number(o.angleDeg) };
      }
      return invalid(`unsupported op "${String(kind)}"`);
    });
    const blueprint: Blueprint = { version: 1, parts, ops, ...(bp.data === undefined ? {} : { data }) };
    const estimate = estimateBlueprint(blueprint,lim,bp.data as object | undefined);
    if (estimate.labelCount > lim.maxLabels) limit('labels exceed maxLabels (including arrays)');
    if (estimate.texturePixels > lim.maxTexturePixels) limit('textures exceed maxTexturePixels (including arrays)');
    where = `blueprint.ops[${Math.max(0, ops.length - 1)}] cumulative budget`;
    if (estimate.vertices > lim.maxVertices) limit(`estimated vertices ${estimate.vertices} exceed maxVertices ${lim.maxVertices}`);
    if (estimate.intermediateVertices > lim.maxIntermediateVertices) limit('estimated allocations exceed maxIntermediateVertices');
    if (!Number.isFinite(estimate.memoryBytes) || estimate.memoryBytes > lim.maxMemoryBytes) limit('estimated allocations exceed maxMemoryBytes');
    // Keep the prepared buffers available to the executor without including
    // them in the legacy validation payload when enumerating or serializing it.
    const result = { blueprint, estimate };
    Object.defineProperty(result, 'estimate', { enumerable: false });
    return result;
  } catch (error) {
    const e = error as { code?: string; message?: string } | null;
    return { error: { code: e?.code === 'blueprint-limit' ? 'blueprint-limit' : 'blueprint-invalid', message: e?.message ?? `${where}: invalid blueprint` } };
  }
}

export type BlueprintExecResult =
  | { ok: true; parts: Map<string, Object3D>; roots: Object3D[]; ownedGeometries: BufferGeometry[]; ownedMaterials: Material[]; ownedTextures?: Texture[]; vertices: number }
  | { ok: false; code: BlueprintErrorCode; message: string };
/** unitsPerMm is the single host-edge conversion; all intermediate geometry stays in mm. */
export type BlueprintExecutor = (bp: Blueprint, opts: { unitsPerMm: number; maxVertices: number; limits?: Partial<BlueprintLimits>; materials?: ReadonlyMap<string, Material> }) => BlueprintExecResult;
export const BLUEPRINT_EXECUTOR_VERSION = 3;
/** Exported result metadata, tied to the source hash (never a component/claim). */
export const BLUEPRINT_RESOURCE_MARKER = 'rvParametricBlueprintCodeHash';
export const BLUEPRINT_LABEL_MARKER = 'rvParametricLabelCodeHash';
export const BLUEPRINT_SHAPE_MARKER = 'rvParametricShapeOps';
let executor: BlueprintExecutor | null = null;
let geometryFactoryVersion: number | null = null;
export function registerBlueprintExecutor(fn: BlueprintExecutor | null, factoryVersion: number | null = geometryFactoryVersion): void {
  executor = fn;
  // Availability may change without changing the known resource contract.
  // A community process that never had a provider keeps the unknown version.
  if (fn) geometryFactoryVersion = factoryVersion;
}
export function getBlueprintExecutor(): BlueprintExecutor | null { return executor; }

/** A pre-generator resource declaration. No Private version imports in Core. */
export function blueprintHashResources(materials: readonly { Name: string; ContentHash: string }[], usesLabels = false) {
  return { ExecutorVersion: BLUEPRINT_EXECUTOR_VERSION, GeometryFactoryVersion: geometryFactoryVersion,
    ...(usesLabels ? { Labels: blueprintLabelVersions() } : {}),
    Materials: [...materials].sort((a, b) => a.Name < b.Name ? -1 : a.Name > b.Name ? 1 : 0) };
}
