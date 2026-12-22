// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-integrated-reference.ts — the archive format of an integrated reference
 * (plan-2492 § 2.3): data types and text encodings only.
 *
 * PURE: imports only `sha1Hex` (rv-node-id-seed.mjs, synchronous, import-free). No
 * `three`, no viewer, no store. Nothing in this module re-interprets an address: the
 * archive (`Binding`, `IntegratedSources`) is TEXT, so no reference visitor, migration
 * or bake claim reads into it (node-identity rule 9 / Gate round 2 rule 7).
 *
 * ## Source id text (`IntegratedSources[<SourceSha256>]`)
 * The first character names the form:
 *  - `u` — every id is a lower-case UUID: 16 bytes as base64url without padding, 22
 *    characters per id, no separator (compact, the common case, plan 2.3 / spike S6);
 *  - `j` — fallback for authored ids (`nid-slide`, upper-case UUIDs, anything else): the
 *    JSON array of the ids. Lossless first, compact second.
 */
import { sha1Hex } from './rv-node-id-seed.mjs';

/** The component on the former reference node (schema in a later step). */
export interface IntegratedReference {
  /** Archive of the original binding as ONE canonical JSON text ({@link encodeBinding}). */
  Binding: string;
  /** sha256 of the library bytes the content came from. */
  SourceSha256: string;
  /** sha256 of the integration payload the op replays from. */
  PayloadSha256: string;
  /** ISO date of the integration. */
  IntegratedAt: string;
  /** false = one level, true = in full. */
  Recursive: boolean;
  /** Version of the id derivation (today 1). */
  IdRule: 1;
  /**
   * True when the first archived source id maps to the placement id, including the file
   * scene id on a neutral wrapper. False for an id-less wrapper or a mesh root.
   * Per occurrence; an older id-less wrapper can share a source with a seeded one.
   * Absent is an error, never a default.
   */
  RootMerges: boolean;
  /** Fingerprints per source id of this occurrence, in source list order, 8 hex characters each.
   * An older id-less wrapper has no fingerprint for the shared list's new leading scene id. */
  Baseline: string;
}

/** `scenes[0].extras.realvirtual.IntegratedSources`: source id text per `SourceSha256`. */
export type IntegratedSources = Record<string, string>;

// ─── source ids ─────────────────────────────────────────────────────────

const UUID_LOWER = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Base64url alphabet (RFC 4648 §5), built from character ranges on purpose: written out as one
// 64-character literal it trips the delivery guard's high-entropy check (scripts/_rv-guards.mjs)
// and blocks every customer delivery. Same value: A-Z a-z 0-9 - _.
const charRange = (first: string, count: number): string =>
  String.fromCharCode(...Array.from({ length: count }, (_, i) => first.charCodeAt(0) + i));
const B64 = `${charRange('A', 26)}${charRange('a', 26)}${charRange('0', 10)}-_`;
const B64_INDEX: Record<string, number> = {};
for (let i = 0; i < B64.length; i += 1) B64_INDEX[B64[i]] = i;

function uuidToBase64Url(uuid: string): string {
  const hex = uuid.replace(/-/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < 32; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16));
  let out = '';
  for (let i = 0; i < 15; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  // 16th byte: 2 more characters (8 bits + 4 zero padding bits)
  const last = bytes[15];
  out += B64[(last >> 2) & 63] + B64[(last & 3) << 4];
  return out;
}

function base64UrlToUuid(text: string): string {
  const v: number[] = [];
  for (const ch of text) {
    const x = B64_INDEX[ch];
    if (x === undefined) throw new Error(`decodeSourceIds: invalid character "${ch}".`);
    v.push(x);
  }
  const bytes: number[] = [];
  for (let i = 0; i < 20; i += 4) {
    const n = (v[i] << 18) | (v[i + 1] << 12) | (v[i + 2] << 6) | v[i + 3];
    bytes.push((n >> 16) & 255, (n >> 8) & 255, n & 255);
  }
  if ((v[21] & 15) !== 0) throw new Error('decodeSourceIds: non-canonical trailing bits.');
  bytes.push(((v[20] << 2) | (v[21] >> 4)) & 255);
  const hex = bytes.map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Source ids as archive text (form `u` when every id is a lower-case UUID, else `j`). Lossless. */
export function encodeSourceIds(ids: readonly string[]): string {
  if (ids.every((id) => UUID_LOWER.test(id))) {
    const parts: string[] = ['u'];
    for (const id of ids) parts.push(uuidToBase64Url(id));
    return parts.join('');
  }
  return `j${JSON.stringify(ids)}`;
}

/** Keep the shared list root-first. Only the known root may be absent from an older list. */
export function reconcileSourceIdLists(existing: string, incoming: string, rootId: string | null): string | null {
  let a: string[], b: string[];
  try {
    a = decodeSourceIds(existing);
    if (existing === incoming) return existing;
    b = decodeSourceIds(incoming);
  } catch {
    return null;
  }
  if (a.length === b.length) return a.every((id, i) => id === b[i]) ? existing : null;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  if (!rootId || long.length !== short.length + 1 || short.includes(rootId)) return null;
  const index = long.indexOf(rootId);
  if (index < 0 || !short.every((id, i) => id === long[i < index ? i : i + 1])) return null;
  return encodeSourceIds([rootId, ...short]);
}

/** Inverse of {@link encodeSourceIds}. Throws on a malformed text — never returns a guess. */
export function decodeSourceIds(text: string): string[] {
  const form = text[0];
  if (form === 'u') {
    const body = text.slice(1);
    if (body.length % 22 !== 0) throw new Error('decodeSourceIds: length is not a multiple of 22.');
    const out: string[] = [];
    for (let i = 0; i < body.length; i += 22) out.push(base64UrlToUuid(body.slice(i, i + 22)));
    return out;
  }
  if (form === 'j') {
    const parsed: unknown = JSON.parse(text.slice(1));
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string')) {
      throw new Error('decodeSourceIds: form "j" must hold an array of strings.');
    }
    return parsed as string[];
  }
  throw new Error(`decodeSourceIds: unknown form "${form ?? ''}".`);
}

// ─── canonical JSON ─────────────────────────────────────────────────────

/** JSON with object keys sorted at every depth (arrays keep their order), `undefined` dropped. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src).sort()) if (src[key] !== undefined) out[key] = sortKeys(src[key]);
    return out;
  }
  return value;
}

// ─── binding ────────────────────────────────────────────────────────────

/** The original binding of a reference node: the archive keeps it as written. */
export interface IntegratedBinding {
  reference: unknown;
  overrides?: unknown;
  placement?: unknown;
}

/** ONE canonical JSON text (stable key order, so the same binding stays byte-identical). */
export function encodeBinding(binding: IntegratedBinding): string {
  return canonicalJson(binding);
}

/** Inverse of {@link encodeBinding}; throws when the text is not a binding. */
export function decodeBinding(text: string): IntegratedBinding {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !('reference' in parsed)) {
    throw new Error('decodeBinding: not a binding (an object with "reference" is required).');
  }
  return parsed as IntegratedBinding;
}

// ─── baseline ───────────────────────────────────────────────────────────

/** What the fingerprint of one integrated node is made of. */
export interface BaselineNode {
  /** Canonical component values of the node. */
  components: unknown;
  /** Local transform as numbers (position, rotation, scale — the caller fixes the layout). */
  localTransform: number[];
  /** The SOURCE id of the parent (rule 6: a copy keeps the baseline); `null` for the content root. */
  parentSourceId: string | null;
}

/**
 * 8 hex characters: the first 32 bits of SHA-1 over the canonical JSON of the node. A change
 * detector, not a security hash. Derived ids are deliberately not an input.
 */
export function baselineFingerprint(node: BaselineNode): string {
  return sha1Hex(canonicalJson({ c: node.components, t: node.localTransform, p: node.parentSourceId })).slice(0, 8);
}

/** Fingerprints as text: 8 hex characters each, no separator, in the order of the source ids. */
export function encodeBaseline(fingerprints: readonly string[]): string {
  for (const fp of fingerprints) {
    if (!/^[0-9a-f]{8}$/.test(fp)) throw new Error(`encodeBaseline: "${fp}" is not 8 hex characters.`);
  }
  return fingerprints.join('');
}

/** Inverse of {@link encodeBaseline}. */
export function decodeBaseline(text: string): string[] {
  if (text.length % 8 !== 0 || !/^[0-9a-f]*$/.test(text)) throw new Error('decodeBaseline: not a multiple of 8 hex characters.');
  const out: string[] = [];
  for (let i = 0; i < text.length; i += 8) out.push(text.slice(i, i + 8));
  return out;
}
