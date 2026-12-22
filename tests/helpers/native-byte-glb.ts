// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Actual glTF JSON + BIN, including a visible saved result. No provenance or grants. */
import type { ParametricComponentExtras } from '../../src/core/engine/rv-parametric-component';

export type NativeCarrier = 'nodes' | 'meshes' | 'primitives' | 'scenes';
type NativeByteDefinition<R> = Omit<ParametricComponentExtras, 'Runtime'> & { Runtime: R };
export function nativeByteDefinition(code: string): NativeByteDefinition<'Three'>;
export function nativeByteDefinition(code: string, runtime: unknown): NativeByteDefinition<unknown>;
export function nativeByteDefinition(code: string, runtime: unknown = 'Three'): NativeByteDefinition<unknown> {
  return { ApiVersion: 1, Runtime: runtime, Code: code, CodeHash: 'file-hash-is-not-authority',
    Params: [{ Name: 'W', Type: 'number', Unit: 'mm', Default: 100 }], Values: { W: 100 }, Materials: [] };
}

export function encodeByteGlb(json: Record<string, unknown>, bin = new Uint8Array(0)): ArrayBuffer {
  const utf8 = new TextEncoder().encode(JSON.stringify(json));
  const jsonLength = (utf8.length + 3) & ~3, binLength = (bin.length + 3) & ~3;
  const out = new Uint8Array(12 + 8 + jsonLength + (binLength ? 8 + binLength : 0));
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, out.length, true);
  view.setUint32(12, jsonLength, true); view.setUint32(16, 0x4e4f534a, true);
  out.fill(32, 20, 20 + jsonLength); out.set(utf8, 20);
  if (binLength) {
    view.setUint32(20 + jsonLength, binLength, true); view.setUint32(24 + jsonLength, 0x004e4942, true);
    out.set(bin, 28 + jsonLength);
  }
  return out.buffer;
}

export function nativeByteGlb(code: string, options: {
  carrier?: NativeCarrier; runtime?: unknown; macros?: unknown[];
  patch?: (json: Record<string, any>) => void;
} = {}): ArrayBuffer {
  const definition = nativeByteDefinition(code, options.runtime === undefined ? 'Three' : options.runtime);
  const pc = { realvirtual: { ParametricComponent: definition } };
  const primitive: Record<string, unknown> = { attributes: { POSITION: 0 }, mode: 4 };
  const mesh: Record<string, unknown> = { name: 'SavedMesh', primitives: [primitive] };
  const nodes: Record<string, unknown>[] = [
    { name: 'Family', children: [1], extras: { realvirtual: { NodeId: 'byte-family' } } },
    { name: '_Generated', children: [2] },
    { name: 'SavedMesh', mesh: 0 },
  ];
  const scene: Record<string, unknown> = { name: 'Asset', nodes: [0], extras: { realvirtual: { NodeId: 'byte-root', ...(options.macros ? { Macros: options.macros } : {}) } } };
  const carrier = options.carrier ?? 'nodes';
  if (carrier === 'nodes') (nodes[0].extras as any).realvirtual.ParametricComponent = definition;
  if (carrier === 'meshes') mesh.extras = pc;
  if (carrier === 'primitives') primitive.extras = pc;
  if (carrier === 'scenes') (scene.extras as any).realvirtual.ParametricComponent = definition;
  const positions = new Float32Array([0, 0, 0, 0.1, 0, 0, 0, 0.1, 0]);
  const json: Record<string, any> = {
    asset: { version: '2.0' }, scene: 0, scenes: [scene], nodes, meshes: [mesh],
    buffers: [{ byteLength: positions.byteLength }], bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: positions.byteLength }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [0.1, 0.1, 0] }],
  };
  options.patch?.(json);
  return encodeByteGlb(json, new Uint8Array(positions.buffer));
}

export function nativeByteMacro(command: string, args: Record<string, unknown>, name = 'loaded'): Record<string, unknown> {
  return { $schema: 'rv-macro/1', name, document: { name: 'Asset' }, steps: [{ kind: 'command', command, args,
    note: { author: 'agent' }, result: { status: 'ok' }, at: '2026-11-17T00:00:00.000Z' }] };
}
