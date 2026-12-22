// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-parametric-native — the seam of the `Runtime: Three` rule code (plan-2429 Phase 2).
 *
 * A family with `ParametricComponent.Runtime = 'Three'` does not run in the
 * QuickJS sandbox: its `generate(v, parts, THREE, RV)` runs in this tab with the
 * real three.js and full tab authority, only where the key and opening decision in
 * `rv-native-grant-decision.ts` allows it. The runner itself is commercial code; the
 * `parametric-blueprint` feature registers it here on activation. Core never
 * imports the runner (tier-boundary 5, 7): without it a `Three` family reports
 * "unavailable" and keeps its saved `_Generated`.
 *
 * The runner hands back a finished tree whose named nodes become generated
 * parts; `assemble()` then gives them NodeIds, validates and attaches the
 * components, exactly as for a blueprint result.
 */

import {
  Group, Matrix4, Mesh, Object3D, Quaternion, Vector3, type BufferGeometry, type Material, type Texture,
} from 'three';
import type { ParamValue } from './rv-parametric-component';
import type { PartInfo, PlanComponent, PlanMessage } from './rv-parametric-generator';
import { DEFAULT_BLUEPRINT_LIMITS } from './rv-parametric-blueprint';
import { parseSnapName } from '../connect/snap-name-parser';
import { canonicalJSON, sha256Hex, sha256HexBytes } from './rv-parametric-hash';
import { getNodeId } from './rv-node-id';

/** Contract version of `generate(v, parts, THREE, RV)`; part of every `Three` InputHash. */
export { NATIVE_RULE_API_VERSION } from './rv-native-consent-key';
import { NATIVE_RULE_API_VERSION } from './rv-native-consent-key';

/** Error code of a `Three` family where no runner is registered. */
export const NATIVE_UNAVAILABLE_CODE = 'parametric-native-unavailable';
export const NATIVE_UNAVAILABLE_MESSAGE =
  'Component code (Runtime Three) is unavailable in this edition; the saved geometry is kept';

export interface NativeRuleInput {
  /** The rule source; defines `function generate(v, parts, THREE, RV)`. */
  code: string;
  /** Normalized parameter values. */
  values: Readonly<Record<string, ParamValue>>;
  /** Read-only base part descriptions (no geometry is lent to the code). */
  parts: readonly PartInfo[];
  /** Declared materials resolved before the run (`Materials` bindings), by preset name. */
  materials?: ReadonlyMap<string, Material>;
  /** Limits of the result (2.3 Nr. 4); default {@link nativeLimits}. */
  limits?: Partial<NativeLimits>;
}

/**
 * Limits of a `Three` result (plan-2429 2.3 Nr. 4). `maxVertices` bounds the
 * UNIQUE vertices (each BufferGeometry once), `maxExpandedVertices` the
 * vertices as drawn after the bake (each mesh counted): shared geometry is
 * cheap in the file but expands in the chunk (Phase 0.3).
 */
export interface NativeLimits {
  maxVertices: number;
  maxExpandedVertices: number;
  maxParts: number;
  maxDepth: number;
  maxStringLength: number;
}

/** Hierarchy depth limit of a `Three` result (same as the parent chain limit of the assembly). */
export const NATIVE_MAX_DEPTH = 16;

/** The defaults: the blueprint limits plus `maxExpandedVertices` (all in `DEFAULT_BLUEPRINT_LIMITS`). */
export function nativeLimits(over: Partial<NativeLimits> = {}): NativeLimits {
  return {
    maxVertices: DEFAULT_BLUEPRINT_LIMITS.maxVertices,
    maxExpandedVertices: DEFAULT_BLUEPRINT_LIMITS.maxExpandedVertices,
    maxParts: DEFAULT_BLUEPRINT_LIMITS.maxParts,
    maxDepth: NATIVE_MAX_DEPTH,
    maxStringLength: DEFAULT_BLUEPRINT_LIMITS.maxStringLength,
    ...over,
  };
}

/** Problems found while turning the code's result into parts (shown in the draft report and Problems). */
export interface NativeRuleProblem { code: string; part: string; message: string }

export type NativeRuleResult =
  | {
      ok: true;
      /** Detached top-level nodes; they become children of `_Generated`. */
      roots: Object3D[];
      /** Every node of the result by its (unique) name; each becomes a generated part with a NodeId. */
      parts: Map<string, Object3D>;
      /** `components` of the result, node names resolved against `parts`. */
      components: PlanComponent[];
      messages: PlanMessage[];
      /** Everything the run allocated; owned by the variant from here on. */
      ownedGeometries: BufferGeometry[];
      ownedMaterials: Material[];
      ownedTextures: Texture[];
      /** Vertices over all meshes (shared geometry counted per mesh) = expanded vertices. */
      vertices: number;
      /** Vertices over all distinct geometries (each counted once). */
      uniqueVertices: number;
      problems: NativeRuleProblem[];
      /** Preset names the code asked `RV.material` for (2.8 Nr. 9). */
      usedMaterials?: string[];
    }
  | { ok: false; code: string; message: string };

export type NativeRuleRunner = (input: NativeRuleInput) => Promise<NativeRuleResult>;

// ─── Run token (fix round Phase 2, finding 2; reduction 2026-11-17) ───────

/**
 * Proof that the grant decision in `rv-native-run-consent.ts` allowed exactly this
 * `Three` code: the hash of the code that was checked. `buildVariant` executes
 * a `Three` family only with a token whose code hash equals the code it is
 * about to run; anything else is refused. A token is used once. Tokens are
 * minted only by `rv-native-run-consent.ts` (guarded by a test).
 */
export interface NativeConsentToken {
  readonly runtime: 'Three';
  readonly codeHash: string;
  readonly key: string;
  readonly documentOpenId: number;
}

const issuedTokens = new WeakSet<object>();

/** Only `rv-native-run-consent.ts` calls this, after its key decision allowed the code. */
export function mintNativeConsent(codeHash: string, key: string, documentOpenId: number): NativeConsentToken {
  const token: NativeConsentToken = Object.freeze({ runtime: 'Three', codeHash, key, documentOpenId });
  issuedTokens.add(token);
  return token;
}

/** True (once) when `token` was minted by the run rule for code with `codeHash`; a covering token is used up. */
export function nativeConsentCovers(token: unknown, codeHash: string): token is NativeConsentToken {
  const covers = !!token && typeof token === 'object' && issuedTokens.has(token)
    && (token as NativeConsentToken).runtime === 'Three' && (token as NativeConsentToken).codeHash === codeHash;
  if (covers) issuedTokens.delete(token as object);
  return covers;
}

let runner: NativeRuleRunner | null = null;
let runnerVersion: number | null = null;

/** Installed by the `parametric-blueprint` feature body; `null` uninstalls (tests). */
export function registerNativeRuleRunner(fn: NativeRuleRunner | null, version: number | null = runnerVersion): void {
  runner = fn;
  if (fn) runnerVersion = version;
}

export function getNativeRuleRunner(): NativeRuleRunner | null { return runner; }

/**
 * The `InputHash` part of a `Three` family (plan-2429 2.8 Nr. 9): runtime, API
 * and runner version and the declared material bindings with their content
 * hashes. `RV.material` binds only declared names, so the declared set covers
 * every preset the code can use; a material change at equal code changes the hash.
 */
export function nativeHashResources(materials: readonly { Name: string; ContentHash: string }[]) {
  return {
    Runtime: 'Three' as const,
    ApiVersion: NATIVE_RULE_API_VERSION,
    RunnerVersion: runnerVersion,
    Materials: [...materials].sort((a, b) => a.Name < b.Name ? -1 : a.Name > b.Name ? 1 : 0)
      .map(m => ({ Name: m.Name, ContentHash: m.ContentHash })),
  };
}

// ─── Result checks (pure; fix round Phase 2, finding 3 = plan 2.8 Nr. 10) ──

/** A refusal of a `Three` result; `code` is the problem code shown to the user. */
export class NativeCheckError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

interface AttributeLike {
  itemSize: number; count: number; array: ArrayLike<number>;
  isInterleavedBufferAttribute?: boolean; offset?: number; data?: { array: ArrayLike<number>; stride: number };
  getX(i: number): number;
}

/** Required item sizes of the attributes the bake and the exporter read (position, normal, uv). */
const ITEM_SIZES: Readonly<Record<string, number>> = { position: 3, normal: 3, uv: 2, uv1: 2, uv2: 2 };

function finiteAttribute(a: AttributeLike): boolean {
  const array = a.array;
  for (let i = 0; i < array.length; i++) if (!Number.isFinite(array[i])) return false;
  return true;
}

/**
 * The one representation a `Three` result may use (plan-2429, Codex MEDIUM 4/5):
 * plain `Float32Array` attributes, not normalized, not interleaved; any other
 * array class (Float16, integer, interleaved) is refused before checks and
 * digest, so the digest's raw bytes always mean the same values.
 */
function checkAttribute(name: string, a: AttributeLike | undefined, label: string, vertices: number | null): void {
  if (!a || typeof a.itemSize !== 'number' || !a.array) throw new NativeCheckError('parametric-native-invalid', `${label}: attribute ${name} is not a buffer attribute`);
  const size = ITEM_SIZES[name];
  if (size === undefined) {
    throw new NativeCheckError('parametric-native-unsupported', `parametric-native-unsupported: attribute ${name} (${label}); only position, normal and uv`);
  }
  if (a.isInterleavedBufferAttribute || !(a.array instanceof Float32Array) || (a as { normalized?: boolean }).normalized) {
    throw new NativeCheckError('parametric-native-unsupported', `parametric-native-unsupported: attribute ${name} must be a plain Float32 attribute (${label})`);
  }
  if (a.itemSize !== size) {
    throw new NativeCheckError('parametric-native-invalid', `${label}: attribute ${name} must have item size ${size}, not ${a.itemSize}`);
  }
  if (vertices !== null && a.count !== vertices) {
    throw new NativeCheckError('parametric-native-invalid', `${label}: attribute ${name} has ${a.count} items for ${vertices} vertices`);
  }
  if (!finiteAttribute(a)) throw new NativeCheckError('parametric-native-nonfinite', `${label}: attribute ${name} has non-finite values`);
}

/**
 * Shape and finiteness of one geometry: position (item size 3), normal (3) and
 * uv (2), every attribute and every morph attribute finite and as long as the
 * positions, an integral index inside the vertex range. Returns the vertex count.
 */
export function checkNativeGeometry(geometry: BufferGeometry, label: string): number {
  if (!(geometry as { isBufferGeometry?: boolean } | undefined)?.isBufferGeometry) {
    throw new NativeCheckError('parametric-native-invalid', `${label} has no BufferGeometry`);
  }
  const position = geometry.getAttribute('position') as unknown as AttributeLike | undefined;
  if (!position) throw new NativeCheckError('parametric-native-invalid', `${label} has no position attribute`);
  // Fix round 3 (C3, C5): a part for machine geometry neither morphs nor is skinned.
  // Refused instead of supported: the mm → m conversion, the digest and the bake
  // would each need their own handling of it.
  for (const list of Object.values(geometry.morphAttributes ?? {})) {
    if (!Array.isArray(list) || list.length > 0) {
      throw new NativeCheckError('parametric-native-unsupported', `parametric-native-unsupported: morph targets (${label})`);
    }
  }
  if (geometry.getAttribute('skinIndex') || geometry.getAttribute('skinWeight')) {
    throw new NativeCheckError('parametric-native-unsupported', `parametric-native-unsupported: skinning (${label})`);
  }
  const range = geometry.drawRange;
  if (range && (range.start !== 0 || range.count !== Infinity)) {
    throw new NativeCheckError('parametric-native-unsupported', `parametric-native-unsupported: draw range (${label})`);
  }
  checkAttribute('position', position, label, null);
  const count = position.count;
  for (const [name, a] of Object.entries(geometry.attributes)) checkAttribute(name, a as unknown as AttributeLike, label, count);
  const index = geometry.getIndex() as unknown as AttributeLike | null;
  if (index) {
    if (index.itemSize !== 1) throw new NativeCheckError('parametric-native-invalid', `${label}: the index must have item size 1`);
    if (!(index.array instanceof Uint16Array) && !(index.array instanceof Uint32Array)) {
      throw new NativeCheckError('parametric-native-unsupported', `parametric-native-unsupported: the index must be Uint16 or Uint32 (${label})`);
    }
    for (let i = 0; i < index.count; i++) {
      const v = index.getX(i);
      if (!Number.isInteger(v) || v < 0 || v >= count) {
        throw new NativeCheckError('parametric-native-invalid', `${label}: index ${v} is outside its ${count} vertices`);
      }
    }
  }
  return count;
}

const finite = (values: ArrayLike<number>): boolean => {
  for (let i = 0; i < values.length; i++) if (!Number.isFinite(values[i])) return false;
  return true;
};

/**
 * Transforms of a checked tree (2.8 Nr. 10, bake-picking 14): TRS of every
 * node, every manual matrix, every composed world matrix (relative to `root`)
 * and every TRANSFORMED vertex position are finite. Runs before bounds, export
 * and bake. Geometry must have passed {@link checkNativeGeometry}.
 */
export function checkNativeTransforms(root: Object3D, nameOf: (node: Object3D) => string = n => n.name, includeRoot = false): void {
  const world = new Matrix4();
  const p = new Vector3();
  const visit = (node: Object3D, parentWorld: Matrix4 | null): void => {
    const label = `Node "${nameOf(node)}"`;
    if (!finite(node.position.toArray()) || !finite(node.quaternion.toArray()) || !finite(node.scale.toArray())) {
      throw new NativeCheckError('parametric-native-nonfinite', `${label} has a non-finite transform`);
    }
    const local = node.matrixAutoUpdate ? new Matrix4().compose(node.position, node.quaternion, node.scale) : node.matrix.clone();
    if (!finite(local.elements)) throw new NativeCheckError('parametric-native-nonfinite', `${label} has a non-finite matrix`);
    const nodeWorld = parentWorld ? new Matrix4().multiplyMatrices(parentWorld, local) : local;
    if (!finite(nodeWorld.elements)) throw new NativeCheckError('parametric-native-nonfinite', `${label} has a non-finite world matrix`);
    const geometry = (node as { isMesh?: boolean; geometry?: BufferGeometry }).isMesh ? (node as unknown as { geometry: BufferGeometry }).geometry : null;
    const position = geometry?.getAttribute('position') as unknown as AttributeLike | undefined;
    if (position) {
      world.copy(nodeWorld);
      const a = position as unknown as { getX(i: number): number; getY(i: number): number; getZ(i: number): number };
      for (let i = 0; i < position.count; i++) {
        p.set(a.getX(i), a.getY(i), a.getZ(i)).applyMatrix4(world);
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) {
          throw new NativeCheckError('parametric-native-nonfinite', `${label}: a transformed vertex position is not finite`);
        }
      }
    }
    for (const child of node.children) visit(child, nodeWorld);
  };
  if (includeRoot) visit(root, null);
  else for (const child of root.children) visit(child, null);
}


// ─── Structure, names, counters (plan-2429 Phase 3, 2.3 Nr. 1-5 in the version of 2.8 Nr. 8, 10) ──

/** Separator of qualified names: `<parent>~<child>`; never part of a local name (2.8 Nr. 8). */
export const NATIVE_NAME_SEPARATOR = '~';

/** Exact classes only: subclasses such as InstancedMesh, SkinnedMesh, BatchedMesh, Line or Points are refused. */
const ALLOWED_CLASSES = new Set<unknown>([Group, Object3D, Mesh]);
const typeNameOf = (node: Object3D) => (Object.getPrototypeOf(node)?.constructor as { name?: string } | undefined)?.name || node.type;

/** What {@link prepareNativeResult} found: parts by qualified name and the two counters. */
export interface NativeResultStructure {
  /** Every node below the scene by its qualified name; each becomes a generated part. */
  parts: Map<string, Object3D>;
  /** Qualified name of every part node. */
  qualified: Map<Object3D, string>;
  /** Distinct geometries (each converted and owned once). */
  geometries: Set<BufferGeometry>;
  uniqueVertices: number;
  expandedVertices: number;
  depth: number;
}

function checkLocalName(name: string, limits: NativeLimits): void {
  if (name.length > limits.maxStringLength) {
    throw new NativeCheckError('parametric-native-name', `Node name "${name.slice(0, 40)}…" is longer than ${limits.maxStringLength} characters`);
  }
  if (/[/#~]/.test(name) || name === '_Children' || name === '_Generated') {
    throw new NativeCheckError('parametric-native-name', `Node name "${name}" must not contain "/", "#" or "~" and must not be _Children or _Generated`);
  }
}

/** Manual matrix (`matrixAutoUpdate = false`) → TRS; a shear (not representable as TRS) is refused (2.8 Nr. 10). */
function decomposeManualMatrix(node: Object3D, label: string): void {
  if (node.matrixAutoUpdate) return;
  const m = node.matrix;
  for (const e of m.elements) if (!Number.isFinite(e)) throw new NativeCheckError('parametric-native-nonfinite', `${label} has a non-finite matrix`);
  const p = new Vector3(), q = new Quaternion(), sc = new Vector3();
  m.decompose(p, q, sc);
  const back = new Matrix4().compose(p, q, sc).elements;
  const scale = Math.max(1, ...m.elements.map(Math.abs));
  for (let i = 0; i < 16; i++) {
    if (!(Math.abs(back[i] - m.elements[i]) <= 1e-9 * scale)) {
      throw new NativeCheckError('parametric-native-invalid', `${label} uses a matrix with shear, which cannot be stored as position, rotation and scale`);
    }
  }
  node.position.copy(p); node.quaternion.copy(q); node.scale.copy(sc);
  node.matrixAutoUpdate = true;
  node.updateMatrix();
}

/**
 * The checks of a `Three` result before anything else uses it (2.3 Nr. 1-4, 2.8
 * Nr. 8, 10), in this order: types and depth; local names (unnamed nodes get
 * `<parent>_<index>`); qualification `<parent>~<child>` (snap ports keep their
 * `Snap-*` node name, their part key is qualified); global uniqueness; manual
 * matrices to TRS (shear refused); geometry shape and finiteness; transforms,
 * world matrices and transformed positions finite; the two vertex counters and
 * the part count against their limits. Renames nodes to their qualified names.
 * Throws {@link NativeCheckError}; changes no geometry.
 */
export function prepareNativeResult(scene: Object3D, over: Partial<NativeLimits> = {}): NativeResultStructure {
  const limits = nativeLimits(over);
  const parts = new Map<string, Object3D>();
  const qualified = new Map<Object3D, string>();
  const geometries = new Set<BufferGeometry>();
  let depth = 0, expandedVertices = 0, uniqueVertices = 0;
  const visit = (node: Object3D, parentLocal: string | null, parentQualified: string | null, index: number, level: number): void => {
    if (level > limits.maxDepth) throw new NativeCheckError('parametric-native-invalid', `The result is deeper than ${limits.maxDepth} levels`);
    depth = Math.max(depth, level);
    if (!ALLOWED_CLASSES.has(Object.getPrototypeOf(node)?.constructor)) {
      throw new NativeCheckError('parametric-native-unsupported', `parametric-native-unsupported: ${typeNameOf(node)}`);
    }
    const local = typeof node.name === 'string' && node.name !== '' ? node.name : `${parentLocal ?? 'Node'}_${index}`;
    checkLocalName(local, limits);
    const key = parentQualified === null ? local : `${parentQualified}${NATIVE_NAME_SEPARATOR}${local}`;
    if (parts.has(key)) throw new NativeCheckError('parametric-native-name', `Duplicate generated node name "${key}"`);
    if (parts.size >= limits.maxParts) throw new NativeCheckError('limit-parts', `The result has more than ${limits.maxParts} parts`);
    parts.set(key, node);
    qualified.set(node, key);
    // A snap port is found by its name (`Snap-<AXIS><FLOW>-<TYPEID>`, bake-picking 5): it keeps it.
    node.name = parseSnapName(local) ? local : key;
    decomposeManualMatrix(node, `Node "${key}"`);
    const mesh = node as Mesh;
    if (mesh.isMesh) {
      // Fix round 3 (C7): one material per mesh. Groups only matter for a material
      // array (bake and exporter split by them); one mesh per material says the same.
      if (Array.isArray(mesh.material)) {
        throw new NativeCheckError('parametric-native-unsupported', `parametric-native-unsupported: material arrays (Mesh "${key}" — use one mesh per material)`);
      }
      if (mesh.morphTargetInfluences?.length || mesh.morphTargetDictionary && Object.keys(mesh.morphTargetDictionary).length) {
        throw new NativeCheckError('parametric-native-unsupported', `parametric-native-unsupported: morph targets (Mesh "${key}")`);
      }
      const count = checkNativeGeometry(mesh.geometry, `Mesh "${key}"`);
      expandedVertices += count;
      if (!geometries.has(mesh.geometry)) { geometries.add(mesh.geometry); uniqueVertices += count; }
      if (uniqueVertices > limits.maxVertices) {
        throw new NativeCheckError('limit-vertices', `generated unique vertices exceed ${limits.maxVertices}`);
      }
      if (expandedVertices > limits.maxExpandedVertices) {
        throw new NativeCheckError('limit-vertices', `generated vertices after expansion (shared geometry counted per mesh) exceed ${limits.maxExpandedVertices}`);
      }
    }
    node.children.forEach((child, i) => visit(child, local, key, i, level + 1));
  };
  scene.children.forEach((child, i) => visit(child, null, null, i, 1));
  checkNativeTransforms(scene, n => qualified.get(n) ?? n.name);
  return { parts, qualified, geometries, uniqueVertices, expandedVertices, depth };
}

// ─── Canonical digest (2.8 Nr. 7) ───────────────────────────────────────────

function attributeBytes(a: { array: ArrayLike<number> & { buffer?: ArrayBufferLike; byteOffset?: number; byteLength?: number } }): Uint8Array {
  const array = a.array as unknown as ArrayBufferView;
  return new Uint8Array(array.buffer as ArrayBuffer, array.byteOffset, array.byteLength);
}

async function geometryDigest(g: BufferGeometry): Promise<string> {
  const parts: unknown[] = [];
  const attrs = g.attributes as Record<string, { itemSize: number; count: number; normalized: boolean; array: ArrayLike<number>; isInterleavedBufferAttribute?: boolean; clone?: () => unknown }>;
  for (const name of Object.keys(attrs).sort()) {
    let a = attrs[name];
    if (a.isInterleavedBufferAttribute) a = (a as unknown as { clone(): typeof a }).clone();
    parts.push([name, a.array.constructor.name, a.itemSize, a.normalized, a.count, await sha256HexBytes(attributeBytes(a as never))]);
  }
  const index = g.getIndex();
  if (index) parts.push(['index', index.array.constructor.name, index.count, await sha256HexBytes(attributeBytes(index as never))]);
  parts.push(['groups', g.groups.map(x => [x.start, x.count, x.materialIndex ?? 0])]);
  // Everything else the exporter can write for a geometry (fix round 3, C3).
  parts.push(['drawRange', g.drawRange.start, g.drawRange.count === Infinity ? 'inf' : g.drawRange.count]);
  parts.push(['morph', Object.keys(g.morphAttributes ?? {}).sort(), g.morphTargetsRelative]);
  parts.push(['userData', canonicalJSON(exportedUserData(g.userData))]);
  return sha256Hex(JSON.stringify(parts));
}

/** What the exporter writes of a userData object: every key except runtime bookkeeping (`_`-prefixed, stripped on save). */
function exportedUserData(ud: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(ud ?? {})) if (!k.startsWith('_')) out[k] = v;
  return out;
}

/**
 * Canonical digest of a generated tree (2.8 Nr. 7): hierarchy, names, NodeIds,
 * transforms, geometry content (positions, normals, UVs, indices — every
 * attribute), material names and component fields. Two runs of the same code
 * with the same inputs must give the same digest; otherwise the accept is
 * refused as `parametric-nondeterministic`.
 */
export async function nativeResultDigest(root: Object3D): Promise<string> {
  const geometryHashes = new Map<BufferGeometry, Promise<string>>();
  const rows: unknown[] = [];
  const pending: Promise<void>[] = [];
  const visit = (node: Object3D, parent: number): void => {
    const own = rows.length;
    const mesh = node as Mesh;
    const row: unknown[] = [parent, node.type, node.name, getNodeId(node) ?? null,
      node.position.toArray(), node.quaternion.toArray(), node.scale.toArray(), node.visible,
      canonicalJSON(exportedUserData(node.userData)), null];
    rows.push(row);
    if (mesh.isMesh) {
      const g = mesh.geometry;
      if (!geometryHashes.has(g)) geometryHashes.set(g, geometryDigest(g));
      const names = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).map(m => m?.name ?? '');
      pending.push(geometryHashes.get(g)!.then(h => { row[9] = [h, names]; }));
    }
    for (const child of node.children) visit(child, own);
  };
  visit(root, -1);
  await Promise.all(pending);
  return sha256Hex(JSON.stringify(rows));
}
