// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { sha256HexBytes } from './rv-parametric-hash';
import { nativeConsentKey } from './rv-native-consent-key';
import { admitFromBytes, nativeGrants } from '../project/rv-native-grants';
import { readGlbJson } from './rv-binary-resources';

import { nativeByteInventory, decodedKeys, decodedSources, familyInUserData, record } from './rv-native-byte-inventory';
import type { NativeByteInput, NativeSource } from './rv-native-byte-inventory';
import { hasTrustedCode } from './rv-content-code-trust';
export { carryNativeByteKeys, macroDefinitions } from './rv-native-byte-inventory';
export type { NativeByteInput } from './rv-native-byte-inventory';

/** Both raw glTF carriers and post-parser trees share the synchronous inventory. */
export async function collectNativeConsentKeys(input: NativeByteInput): Promise<string[]> {
  const { remembered, sources } = nativeByteInventory(input);
  await Promise.all([...sources.values()].map(async ({ runtime, code, names }) => {
    const key = await nativeConsentKey(runtime, code);
    remembered.add(key); input.onCode?.({ key, runtime, code, names: [...names] });
  }));
  return [...remembered].sort();
}

/** THE byte admission adapter. Unknown keys only become unanswered. */
export async function intakeNativeBytes(openId: number | null | undefined, input: NativeByteInput, mainDocument = false,
  current = () => true): Promise<string[]> {
  const unknownSources: NativeSource[] = [];
  const trustedKeys = new Set<string>();
  const allKeys = await collectNativeConsentKeys({ ...input, onCode: source => {
    if (!current()) return;
    // Verified origin or compiled exact-text evidence, subject to source settings.
    if (source.runtime === 'Three' && hasTrustedCode('Three', source.code)) trustedKeys.add(source.key);
    input.onCode?.(source);
    if (source.runtime !== 'Three') unknownSources.push(source);
    if (openId) nativeGrants.rememberCode(openId, source.key, source.runtime, source.code, source.names);
  } });
  const keys = allKeys.filter(key => !trustedKeys.has(key));
  if (!current()) return keys;
  if (unknownSources.length) {
    const { reportUnknownParametricRuntime } = await import('./rv-parametric-problems');
    if (!current()) return keys;
    for (const source of unknownSources) for (const name of source.names?.length ? source.names : ['Unnamed family']) {
      reportUnknownParametricRuntime(name, source.runtime);
    }
  }
  if (openId && (keys.length || mainDocument)) admitFromBytes(openId, keys, mainDocument);
  const unanswered = openId ? nativeGrants.inspectOpening(openId).unanswered.filter(key => keys.includes(key)) : keys;
  if (unanswered.length) {
    const { reportNativeConsentRequired } = await import('./rv-parametric-problems');
    if (current() && (!openId || nativeGrants.inspectOpening(openId).unanswered.some(key => unanswered.includes(key)))) {
      reportNativeConsentRequired({ requestId: 'native-byte-intake', openId: openId ?? null, keys: unanswered }, 'load');
    }
  }
  return keys;
}

/** Adapters with bytes but no GLTFParser (including caller-supplied import trees). */
export async function intakeNativeGlb(openId: number | null | undefined, bytes: ArrayBuffer, root?: Object3D,
  current = () => true): Promise<string[]> {
  const sources = new Map<string, NativeSource>();
  const keys = await collectNativeGlbKeys(bytes, { json: readGlbJson(bytes), root, onCode: source => sources.set(source.key, source) });
  if (!current()) return keys;
  const decoded = root ?? {};
  decodedKeys.set(decoded, keys);
  decodedSources.set(decoded, [...sources.values()]);
  return intakeNativeBytes(openId, { decoded, root }, false, current);
}

/** Retain derived keys while the GLTFParser JSON still includes every primitive,
 * after identity decode, before parser disposal/bake. Never retain the parser. */
export async function rememberNativeByteKeys(gltf: { scene?: Object3D; parser?: { json?: unknown } }, bytes: ArrayBuffer): Promise<void> {
  const sources = new Map<string, NativeSource>();
  const keys = await collectNativeGlbKeys(bytes, { json: gltf.parser?.json, root: gltf.scene, onCode: source => sources.set(source.key, source) });
  if (gltf.scene && keys.length) { decodedKeys.set(gltf.scene, keys); decodedSources.set(gltf.scene, [...sources.values()]); }
}

/** Before primitive merging reads bounds, and again on its output. Code-free models do not import checks. */
export async function checkNativeByteGeometry(gltf: { scene?: Object3D }): Promise<void> {
  let native = false;
  gltf.scene?.traverse(node => {
    const pc = familyInUserData(node.userData);
    if (record(pc) && pc.Runtime !== undefined && pc.Runtime !== 'Sandbox') native = true;
  });
  if (native && gltf.scene) (await import('./rv-native-saved-geometry')).checkSavedNativeGeometry(gltf.scene);
}

/** Inspect embedded child bytes too; stored hashes never decide admission. */
async function collectNativeGlbKeys(bytes: ArrayBuffer, input: NativeByteInput, seen = new Set<string>()): Promise<string[]> {
  const keys = new Set(await collectNativeConsentKeys(input));
  const json = input.json;
  const asset = record(json) && record(json.asset) ? json.asset : undefined;
  const rv = asset && record(asset.extras) && record(asset.extras.realvirtual) ? asset.extras.realvirtual : undefined;
  if (Array.isArray(rv?.parametricChildren) && rv.parametricChildren.length) {
    const { unpackChildFamilies } = await import('./rv-parametric-bundle');
    for (const child of unpackChildFamilies(new Uint8Array(bytes))) {
      const contentHash = await sha256HexBytes(child.bytes);
      if (seen.has(contentHash)) continue;
      seen.add(contentHash);
      // Neither cycle detection nor consent trusts a stored DocHash.
      const childBytes = new Uint8Array(child.bytes).buffer;
      for (const key of await collectNativeGlbKeys(childBytes, { json: readGlbJson(childBytes), onCode: input.onCode }, seen)) keys.add(key);
    }
  }
  return [...keys].sort();
}
