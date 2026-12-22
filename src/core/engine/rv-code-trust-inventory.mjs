// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** One exact-text inventory and key format for runtime intake and offline staging.
 * Readers supply only GLB JSON and contained BIN children; never resolve authored URLs. */
export const TRUSTED_LIBRARY_CODE_ORIGIN = 'https://library.realvirtual.io';
export const NATIVE_RULE_API_VERSION = 1;
export const NATIVE_CONSENT_FORMAT_VERSION = 1;
export const CONTENT_TRUST_LIMITS = Object.freeze({ keys: 2048, depth: 8, hashes: 4,
  sourceChars: 4 * 1024 * 1024, documents: 256, childBytes: 64 * 1024 * 1024, links: 4096,
  intakes: 32, intakeBytes: 128 * 1024 * 1024 });

export function nativeConsentPayload(runtime, code,
  apiVersion = NATIVE_RULE_API_VERSION, formatVersion = NATIVE_CONSENT_FORMAT_VERSION) {
  if (typeof runtime !== 'string' || typeof code !== 'string'
    || !Number.isSafeInteger(apiVersion) || apiVersion < 1
    || !Number.isSafeInteger(formatVersion) || formatVersion < 1) throw new Error('Invalid native consent key input');
  return JSON.stringify(['rv-native-consent', formatVersion, runtime, code, apiVersion]);
}

const own = (value, key) => value !== null && typeof value === 'object' && Object.hasOwn(value, key) ? value[key] : undefined;
function* carrier(value) {
  const rv = own(own(value, 'extras'), 'realvirtual');
  if (!rv || typeof rv !== 'object' || Array.isArray(rv)) return;
  for (const kind of ['WebComponent', 'Sandbox', 'Three']) {
    const raw = own(rv, kind === 'WebComponent' ? kind : 'ParametricComponent');
    const runtime = own(raw, 'Runtime');
    if (kind === 'Sandbox' && runtime !== undefined && runtime !== 'Sandbox') continue;
    if (kind === 'Three' && runtime !== 'Three') continue;
    const code = own(raw, 'Code');
    if (typeof code === 'string' && code) yield { kind, code };
  }
}

export function* inventoryGlbCode(bytes, readers, current = () => true) {
  let documents = 0, childBytes = 0;
  function* visit(buffer, depth) {
    if (!current() || depth > CONTENT_TRUST_LIMITS.depth || ++documents > CONTENT_TRUST_LIMITS.documents) return;
    const json = readers.readJson(buffer);
    if (!json) return;
    yield* carrier(json);
    for (const name of ['nodes', 'meshes', 'scenes']) {
      const values = own(json, name);
      if (Array.isArray(values)) for (const value of values) {
        if (!current()) return;
        yield* carrier(value);
        const primitives = name === 'meshes' && own(value, 'primitives');
        if (Array.isArray(primitives)) for (const primitive of primitives) yield* carrier(primitive);
      }
    }
    if (depth >= CONTENT_TRUST_LIMITS.depth || documents >= CONTENT_TRUST_LIMITS.documents || !current()) return;
    const children = readers.unpack(buffer, {
      count: CONTENT_TRUST_LIMITS.documents - documents, bytes: CONTENT_TRUST_LIMITS.childBytes - childBytes,
    });
    // Charge all allocated siblings before descending: one budget for the entire tree.
    childBytes += children.reduce((total, child) => total + child.byteLength, 0);
    for (const child of children) {
      if (documents >= CONTENT_TRUST_LIMITS.documents || !current()) break;
      yield* visit(child, depth + 1);
    }
  }
  yield* visit(bytes, 0);
}
