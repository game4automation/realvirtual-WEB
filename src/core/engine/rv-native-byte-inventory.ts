// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { nativeByteLinks } from './rv-native-byte-links';
import { identityIdOf } from './rv-decode-identity';
import { NodeRegistry } from './rv-node-registry';
import { getAssetReference } from './rv-asset-reference';

type RecordValue = Record<string, unknown>;
export const record = (v: unknown): v is RecordValue => !!v && typeof v === 'object' && !Array.isArray(v);
// Computed from the decoded text, NEVER serialized or recovered from a hash field.
export const decodedKeys = new WeakMap<object, readonly string[]>();
export type NativeSource = { key: string; runtime: string; code: string; names?: string[] };
export const decodedSources = new WeakMap<object, readonly NativeSource[]>();

export interface NativeByteInput {
  onCode?: (source: NativeSource) => void;
  /** In-memory metadata holder, never a serialized hash list. */
  decoded?: object;
  json?: unknown;
  root?: Object3D | null;
  definitions?: readonly unknown[];
  macros?: readonly unknown[];
  resolve?: (args: RecordValue) => Object3D | null | undefined;
}

/** Exactly the field lookup used by rawParametricExtras/readFamily. Case variants
 * of realvirtual, ParametricComponent, Code or Runtime are not executable aliases. */
export function familyInUserData(data: unknown): unknown {
  return record(data) && record(data.realvirtual) ? data.realvirtual.ParametricComponent : undefined;
}

/** Both the raw glTF carriers and the post-parser tree use this one collector.
 * No generator, parser, feature body or UI is loaded by a scan. */
export function nativeByteInventory(input: NativeByteInput) {
  const definitions: { raw: unknown; name?: string }[] = (input.definitions ?? []).map(raw => ({ raw }));
  const macros: unknown[] = [...input.macros ?? []];
  const remembered = new Set<string>(input.decoded ? decodedKeys.get(input.decoded) : []);
  if (input.decoded) for (const source of decodedSources.get(input.decoded) ?? []) input.onCode?.(source);
  const extras = (data: unknown, name?: string): void => {
    const pc = familyInUserData(data);
    if (pc !== undefined) definitions.push({ raw: pc, name });
    if (record(data) && record(data.realvirtual) && Array.isArray(data.realvirtual.Macros)) {
      macros.push(...data.realvirtual.Macros);
    }
  };
  // GLTFLoader.assignExtrasToUserData: JSON result, nodes, meshes, primitive
  // geometries, scenes, cameras, lights, animations, materials, texture sources.
  // Enumerate loader carriers, not arbitrary objects/Code strings in extras.
  // Nested families are ordinary entries in nodes[]; every mesh primitive counts.
  const carrier = (value: unknown): void => { if (record(value)) extras(value.extras, typeof value.name === 'string' ? value.name : undefined); };
  if (record(input.json)) {
    const json = input.json;
    carrier(json);
    for (const name of ['nodes', 'meshes', 'scenes', 'cameras', 'animations', 'materials', 'images']) {
      if (Array.isArray(json[name])) for (const value of json[name]) {
        carrier(value);
        if (name === 'meshes' && record(value) && Array.isArray(value.primitives)) value.primitives.forEach(carrier);
      }
    }
    const extensions = json.extensions;
    const lights = record(extensions) && record(extensions.KHR_lights_punctual) ? extensions.KHR_lights_punctual.lights : undefined;
    if (Array.isArray(lights)) lights.forEach(carrier);
  }
  input.root?.traverse(node => {
    for (const key of decodedKeys.get(node) ?? []) remembered.add(key);
    for (const source of decodedSources.get(node) ?? []) input.onCode?.(source);
    extras(node.userData, node.name);
    const mesh = node as Object3D & { geometry?: { userData?: unknown }; material?: { userData?: unknown } | { userData?: unknown }[] };
    extras(mesh.geometry?.userData, node.name);
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) extras(material?.userData, node.name);
  });
  const resolve = input.resolve ?? (input.root ? (args: RecordValue) => {
    const hits: Object3D[] = [];
    input.root!.traverse(node => {
      // A local #id belongs to this file, never to a placed child's file.
      // Compound addresses are resolved by the live registry at replay time.
      for (let parent = node.parent; parent && parent !== input.root; parent = parent.parent) {
        const ref = getAssetReference(parent);
        if (ref && ref.embedded !== true) return;
      }
      if ((typeof args.address === 'string' && args.address === `#${identityIdOf(node)}`)
          || (typeof args.path === 'string' && args.path === NodeRegistry.computeNodePath(node))) hits.push(node);
    });
    return hits.length === 1 ? hits[0] : undefined;
  } : undefined);
  definitions.push(...macroDefinitions(macros, resolve).map(raw => ({ raw, name: 'Loaded macro' })));
  const sources = new Map<string, { runtime: string; code: string; names: Set<string> }>();
  for (const { raw, name } of definitions) {
    if (!record(raw) || raw.Runtime === undefined || raw.Runtime === 'Sandbox') continue;
    // Gates treat every unsupported runtime as Three; parsing still refuses it.
    // Keep its actual representation distinct rather than silently accepting it.
    const runtime = typeof raw.Runtime === 'string' ? raw.Runtime : JSON.stringify(raw.Runtime);
    const code = typeof raw.Code === 'string' ? raw.Code : '';
    const id = JSON.stringify([runtime, code]);
    const source = sources.get(id) ?? { runtime, code, names: new Set<string>() };
    if (name) source.names.add(name);
    sources.set(id, source);
  }
  return { remembered, sources };
}

/** Unwrapping, neutral roots and destructive baking preserve the intake, not a grant. */
export function carryNativeByteKeys(from: object, to: object): void {
  const keys = decodedKeys.get(from);
  if (keys?.length) decodedKeys.set(to, keys);
  const sources = decodedSources.get(from);
  if (sources) decodedSources.set(to, sources);
}

/** Simulate only definition writes, in macro order, so a Runtime-only line uses
 * the effective target Code (including an earlier Code-only line). Replay scans
 * again against its actual target; loading never executes a command. */
export function macroDefinitions(macros: readonly unknown[], resolve?: NativeByteInput['resolve']): unknown[] {
  const out: unknown[] = [];
  for (const macro of macros) {
    if (!record(macro) || !Array.isArray(macro.steps)) continue;
    const states = new Map<unknown, RecordValue>();
    for (const step of macro.steps) {
      if (!record(step) || (step.kind !== undefined && step.kind !== 'command') || !record(step.args)) continue;
      if (record(step.result) && ['noop', 'failed', 'requires-commercial'].includes(String(step.result.status))) continue;
      const args = step.args;
      const target = resolve?.(args);
      const id = target ?? args.address ?? args.path ?? '';
      let state = states.get(id);
      if (!state) {
        const raw = familyInUserData(target?.userData);
        state = record(raw) ? { ...raw } : {};
        states.set(id, state);
      }
      if (step.command === 'web_editor_parametric_define' && typeof args.code === 'string') {
        state.Code = args.code; out.push({ ...state }); continue;
      }
      const definition = args.definition;
      if (['editor.parametricAccept', 'editor.parametricDraft', 'web_editor_parametric_define'].includes(String(step.command)) && record(definition)) {
        Object.assign(state, definition);
        if (typeof state.Code === 'string') out.push({ ...state });
      } else if (step.command === 'editor.setField' && args.componentType === 'ParametricComponent'
          && (args.fieldName === 'Code' || args.fieldName === 'Runtime')) {
        let value = args.valueJson;
        if (typeof value === 'string') { try { value = JSON.parse(value); } catch { /* command validation refuses malformed JSON */ } }
        state[String(args.fieldName)] = value;
        if (typeof state.Code === 'string') out.push({ ...state });
      } else if ((step.command === 'editor.addComponent' || step.command === 'component.setFields') && args.type === 'ParametricComponent') {
        let fields: unknown = step.command === 'editor.addComponent' ? args.propsJson : args.props;
        if (typeof fields === 'string') { try { fields = JSON.parse(fields); } catch { continue; } }
        if (record(fields)) Object.assign(state, fields);
        if (typeof state.Code === 'string') out.push({ ...state });
      }
    }
  }
  return out;
}

/** Synchronous admission predicate, shared with the hashing collector. */
export { hasNativeByteInput, hasNativeGlb, intakeNativeBytesIfPresent, intakeNativeGlbIfPresent } from './rv-native-byte-admission';
nativeByteLinks.has = value => !!decodedKeys.get(value)?.length || !!decodedSources.get(value)?.length;
nativeByteLinks.carry = carryNativeByteKeys;
