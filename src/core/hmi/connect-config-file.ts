// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * connect-config-file — the pure half of "WEB owns the CONNECT file" (plan-2284 §2.2).
 *
 * A model's `documents[].connectRef` points at a `*.connect.json` (schema `rv-connect-config/1.0`,
 * PascalCase keys as CONNECT's `ProjectConnectStore.WriteProfile` writes them). A projectless CONNECT
 * cannot read that file itself, so the viewer pushes it (`PUT /config`) and writes the live state back.
 * This module is the translation between the two shapes and nothing else: no I/O, no store.
 *
 * ## The rules it enforces
 *
 * - **Login fields never travel** (plan Entscheidungs-Log "Credentials", R2 #4). A login field is a
 *   string property named like one of {@link LOGIN_FIELD_NAMES} at ANY depth (nested settings
 *   included), and URL user-info (`mqtt://user:pw@host`). Loading never sends a value from the file:
 *   the field is filled from the gateway's current value of the same interface (the read view returns
 *   `null` for a password, which CONNECT reads as "keep"; a user name it returns verbatim, which keeps
 *   it as well). Writing back never puts one into the file: login fields are dropped, URL user-info
 *   is stripped.
 * - **References are refused, never resolved** (F5). A file whose interface contains
 *   `{"$secretRef": …}` or `${secret:…}` / `${env:…}` is refused in push mode for that interface, and
 *   the write-back keeps the file's own version of it verbatim — a reference is never turned into a
 *   password and never overwritten by the gateway's value.
 * - **Foreign keys survive** (contract-documents-projects R5): unknown top-level keys and unknown
 *   fields inside an interface / signal / mirror / mapping are kept on every write-back.
 */

/** The schema id of a CONNECT project configuration file. */
export const CONNECT_FILE_SCHEMA = 'rv-connect-config/1.0';

/**
 * Property names that carry a login (case-insensitive). CONNECT's own credential list
 * (`ProjectSecrets.CredentialNames`) plus the user name, which CONNECT does not redact but which the
 * project file must not carry either (R2 #4: "inkl. Username").
 */
export const LOGIN_FIELD_NAMES: ReadonlySet<string> = new Set([
  'password', 'token', 'apikey', 'secret', 'passphrase', 'privatekey', 'clientsecret', 'username',
]);

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonObject = { [k: string]: Json };

/** The parsed file. Unknown keys are kept as they are. */
export type ConnectConfigFile = JsonObject;

/** The part of `GET /config` (camelCase) the file and the push are about. */
export interface LiveConnectConfig {
  interfaces?: unknown[];
  mirrors?: unknown[];
  mappings?: unknown[];
  webSocket?: unknown;
  [key: string]: unknown;
}

/** One interface the push refuses, and why. */
export interface RefusedInterface {
  interfaceId: string;
  reason: string;
}

export type ParseConnectFileResult =
  | { ok: true; file: ConnectConfigFile }
  | { ok: false; reason: string };

/** Is this a login field name? */
export function isLoginFieldName(name: string): boolean {
  return LOGIN_FIELD_NAMES.has(name.toLowerCase());
}

const REFERENCE_STRING = /^\$\{(secret|env):[^}]+\}$/;

function isObject(v: unknown): v is JsonObject {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clone<T>(v: T): T {
  return v === undefined ? v : JSON.parse(JSON.stringify(v)) as T;
}

/** Read the file bytes or text. Never throws. */
export function parseConnectFile(input: Uint8Array | string): ParseConnectFileResult {
  let text: string;
  try {
    text = typeof input === 'string' ? input : new TextDecoder().decode(input);
  } catch {
    return { ok: false, reason: 'The configuration file is not text.' };
  }
  // A BOM is what an editor on Windows likes to leave in front of the brace.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, reason: `The configuration file is not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  if (!isObject(parsed)) return { ok: false, reason: 'The configuration file is not a JSON object.' };
  const schema = getKey(parsed, '$schema');
  if (schema !== undefined && schema !== CONNECT_FILE_SCHEMA) {
    return { ok: false, reason: `Unknown configuration schema "${String(schema)}" (expected ${CONNECT_FILE_SCHEMA}).` };
  }
  for (const list of ['Interfaces', 'Mirrors', 'Mappings']) {
    const v = getKey(parsed, list);
    if (v !== undefined && v !== null && !Array.isArray(v)) {
      return { ok: false, reason: `"${list}" in the configuration file is not a list.` };
    }
  }
  return { ok: true, file: parsed };
}

/** A key of `obj`, matched case-insensitively (the file is PascalCase, the live view camelCase). */
function keyOf(obj: JsonObject, name: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(obj, name)) return name;
  const lower = name.toLowerCase();
  return Object.keys(obj).find(k => k.toLowerCase() === lower);
}

function getKey(obj: JsonObject, name: string): Json | undefined {
  const k = keyOf(obj, name);
  return k === undefined ? undefined : obj[k];
}

function listOf(obj: JsonObject | LiveConnectConfig | null | undefined, name: string): Json[] {
  if (!obj) return [];
  const v = getKey(obj as JsonObject, name);
  return Array.isArray(v) ? v : [];
}

/**
 * Interfaces the viewer provisions from the MODEL at runtime (`FMI`, plan-498 — mirrors
 * `isModelManagedInterfaceType` in connect-store, not imported to keep this module pure). They are
 * not configuration: never written into the file, never compared, and a load keeps them running.
 */
function isModelManaged(iface: unknown): boolean {
  if (!isObject(iface)) return false;
  const type = getKey(iface, 'Type');
  return typeof type === 'string' && type.toUpperCase() === 'FMI';
}

/** The live interfaces the file is about. */
function configInterfaces(live: LiveConnectConfig | null | undefined): Json[] {
  return listOf(live, 'interfaces').filter(i => !isModelManaged(i));
}

/** Interface id, whatever the key spelling. */
export function interfaceIdOf(iface: unknown): string {
  if (!isObject(iface)) return '';
  const id = getKey(iface, 'Id');
  return typeof id === 'string' ? id : '';
}

const camel = (k: string): string => (k.startsWith('$') ? k : k.charAt(0).toLowerCase() + k.slice(1));
const pascal = (k: string): string => (k.startsWith('$') ? k : k.charAt(0).toUpperCase() + k.slice(1));

/** Deep copy with camelCase keys (CONNECT config objects have no dictionaries — every key is a property). */
function toCamel(v: Json): Json {
  if (Array.isArray(v)) return v.map(toCamel);
  if (!isObject(v)) return v;
  const out: JsonObject = {};
  for (const [k, x] of Object.entries(v)) out[camel(k)] = toCamel(x);
  return out;
}

/** Remove the user-info of a URL-shaped value (`scheme://user:pw@host/…` → `scheme://host/…`). */
export function stripUrlUserInfo(value: string): string {
  const m = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/|\/\/)([^/?#]*)(.*)$/s.exec(value);
  if (!m) return value;
  const at = m[2].lastIndexOf('@');
  return at < 0 ? value : `${m[1]}${m[2].slice(at + 1)}${m[3]}`;
}

/** Does `v` contain a secret reference anywhere? Returns the path of the first one. */
export function findReference(v: Json, path = ''): string | null {
  if (typeof v === 'string') return REFERENCE_STRING.test(v) ? (path || '(value)') : null;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const hit = findReference(v[i], `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (!isObject(v)) return null;
  if (Object.prototype.hasOwnProperty.call(v, '$secretRef')) return path || '(value)';
  for (const [k, x] of Object.entries(v)) {
    const hit = findReference(x, path ? `${path}.${k}` : k);
    if (hit) return hit;
  }
  return null;
}

/** Every login field (string-valued or null) at any depth, as `[owner, key]` pairs. */
function loginFields(v: Json, out: Array<[JsonObject, string]> = []): Array<[JsonObject, string]> {
  if (Array.isArray(v)) { for (const x of v) loginFields(x, out); return out; }
  if (!isObject(v)) return out;
  for (const [k, x] of Object.entries(v)) {
    if (isLoginFieldName(k) && (typeof x === 'string' || x === null)) out.push([v, k]);
    else loginFields(x, out);
  }
  return out;
}

/** Drop every login field and every URL user-info, in place. Returns the paths it dropped. */
function scrubLogins(v: Json, path = '', dropped: string[] = []): string[] {
  if (Array.isArray(v)) { v.forEach((x, i) => scrubLogins(x, `${path}[${i}]`, dropped)); return dropped; }
  if (!isObject(v)) return dropped;
  for (const [k, x] of Object.entries(v)) {
    const p = path ? `${path}.${k}` : k;
    if (isLoginFieldName(k) && (typeof x === 'string' || x === null)) {
      if (typeof x === 'string' && x !== '') dropped.push(p);
      delete v[k];
    } else if (typeof x === 'string') {
      const stripped = stripUrlUserInfo(x);
      if (stripped !== x) { v[k] = stripped; dropped.push(p); }
    } else {
      scrubLogins(x, p, dropped);
    }
  }
  return dropped;
}

/** The value at the same structural position of `live` as `[owner,key]` has in `root`. */
function samePlace(root: Json, liveRoot: Json, owner: JsonObject, key: string): { owner: JsonObject; key: string } | null {
  // Walk both trees in lock-step; arrays by index, objects by case-insensitive key.
  const walk = (a: Json, b: Json): { owner: JsonObject; key: string } | null => {
    if (a === owner) {
      if (!isObject(b)) return null;
      return { owner: b, key: keyOf(b, key) ?? key };
    }
    if (Array.isArray(a)) {
      if (!Array.isArray(b)) return null;
      for (let i = 0; i < a.length && i < b.length; i++) {
        const hit = walk(a[i], b[i]);
        if (hit) return hit;
      }
      return null;
    }
    if (!isObject(a) || !isObject(b)) return null;
    for (const [k, x] of Object.entries(a)) {
      if (x === null || typeof x !== 'object') continue;
      const bk = keyOf(b, k);
      if (bk === undefined) continue;
      const hit = walk(x, b[bk]);
      if (hit) return hit;
    }
    return null;
  };
  return walk(root, liveRoot);
}

/** Put the gateway's URL user-info back where the file states the same URL without it. */
function restoreUrlUserInfo(out: Json, live: Json): void {
  if (Array.isArray(out)) {
    if (Array.isArray(live)) out.forEach((x, i) => restoreUrlUserInfo(x, live[i] ?? null));
    return;
  }
  if (!isObject(out) || !isObject(live)) return;
  for (const [k, x] of Object.entries(out)) {
    const lk = keyOf(live, k);
    if (lk === undefined) continue;
    const lv = live[lk];
    if (typeof x === 'string' && typeof lv === 'string' && lv !== x && stripUrlUserInfo(lv) === x) {
      out[k] = lv;
    } else if (x !== null && typeof x === 'object') {
      restoreUrlUserInfo(x, lv);
    }
  }
}

/** What {@link toLiveConfig} produced. */
export interface LivePush {
  /** The `PUT /config` body (camelCase). */
  body: { interfaces: Json[]; mirrors: Json[]; mappings: Json[]; webSocket?: unknown };
  /** Interfaces of the file the push refuses (references) — not sent; the gateway's own one is kept. */
  refused: RefusedInterface[];
  /** Paths of login values the FILE contained that were not sent. */
  ignoredLogins: string[];
}

/**
 * The `PUT /config` body for loading `file` into a gateway whose current state is `currentLive`.
 *
 * Gateway-level settings (`webSocket`) are the gateway's and pass through unchanged — a full
 * replace would otherwise reset the gateway's own port to its default. `influxDb` is omitted, which
 * CONNECT reads as "keep".
 */
export function toLiveConfig(file: ConnectConfigFile, currentLive: LiveConnectConfig | null): LivePush {
  const liveIfaces = configInterfaces(currentLive);
  const liveById = new Map(liveIfaces.map(i => [interfaceIdOf(i), i]));
  const refused: RefusedInterface[] = [];
  const ignoredLogins: string[] = [];
  const interfaces: Json[] = [];
  for (const raw of listOf(file, 'Interfaces')) {
    const id = interfaceIdOf(raw);
    const ref = findReference(raw);
    if (ref) {
      refused.push({
        interfaceId: id || '(no id)',
        reason: `The project file stores a credential reference (${ref}) — references are not supported for a `
          + 'gateway without a project folder. The interface was not loaded.',
      });
      const kept = liveById.get(id);
      if (kept !== undefined) interfaces.push(clone(kept));
      continue;
    }
    const out = toCamel(clone(raw));
    ignoredLogins.push(...scrubLogins(out, id || 'interface').filter(p => !p.endsWith('(value)')));
    const live = liveById.get(id);
    if (live !== undefined) {
      // Fill every login field from the gateway's own value at the same place (null = keep).
      const liveCopy = clone(live);
      for (const [owner, key] of loginFields(liveCopy)) {
        const place = samePlace(liveCopy, out, owner, key);
        // Re-create the field where the file has the parent object; a missing parent means the file
        // dropped that whole settings block, and the gateway's credential goes with it.
        if (place) place.owner[place.key] = owner[key];
      }
      restoreUrlUserInfo(out, live);
    }
    interfaces.push(out);
  }
  // Model-managed interfaces keep running: a load replaces the configuration, not the model's FMUs.
  for (const managed of listOf(currentLive, 'interfaces').filter(isModelManaged)) interfaces.push(clone(managed));
  // An interface the push refused that the gateway does not have stays out — and is reported.
  return {
    body: {
      interfaces,
      mirrors: listOf(file, 'Mirrors').map(m => toCamel(clone(m))),
      mappings: listOf(file, 'Mappings').map(m => toCamel(clone(m))),
      ...(currentLive && currentLive.webSocket !== undefined ? { webSocket: clone(currentLive.webSocket) } : {}),
    },
    refused,
    ignoredLogins,
  };
}

/** Identity of an array item for merging: interface Id, signal Name, mirror Id, mapping pair. */
function itemKey(v: Json): string | null {
  if (!isObject(v)) return null;
  const id = getKey(v, 'Id');
  if (typeof id === 'string' && id) return `id:${id}`;
  const name = getKey(v, 'Name');
  if (typeof name === 'string' && name) return `name:${name}`;
  const topic = getKey(v, 'Topic');
  if (typeof topic === 'string' && topic) return `topic:${topic}`;
  const src = getKey(v, 'SourceSignal');
  const dst = getKey(v, 'DestSignal');
  if (typeof src === 'string' && typeof dst === 'string') return `map:${src}>${dst}`;
  return null;
}

/** Merge a live value into the file's previous value: live wins, foreign file keys stay, spelling kept. */
function mergeToFile(live: Json, prev: Json | undefined): Json | undefined {
  if (Array.isArray(live)) {
    const prevList = Array.isArray(prev) ? prev : [];
    const byKey = new Map<string, Json>();
    for (const p of prevList) { const k = itemKey(p); if (k) byKey.set(k, p); }
    return live.map((item, i) => {
      const k = itemKey(item);
      const match = k ? byKey.get(k) : prevList[i];
      return mergeToFile(item, match) ?? null;
    });
  }
  if (!isObject(live)) {
    if (typeof live === 'string') return stripUrlUserInfo(live);
    return live;
  }
  const prevObj = isObject(prev) ? prev : {};
  const out: JsonObject = {};
  // Foreign keys first, in their own order: a field CONNECT does not know is the file's, not ours.
  for (const [k, v] of Object.entries(prevObj)) {
    if (keyOf(live, k) === undefined && !isLoginFieldName(k)) out[k] = clone(v);
  }
  for (const [k, v] of Object.entries(live)) {
    if (isLoginFieldName(k)) continue; // never written (R2 #4)
    if (v === null || v === undefined) continue;
    const name = keyOf(prevObj, k) ?? pascal(k);
    const merged = mergeToFile(v, prevObj[name]);
    if (merged !== undefined) out[name] = merged;
  }
  return out;
}

/**
 * The file to write for the gateway state `live`, on top of what the file said before.
 *
 * `keepInterfaceIds` are interfaces the push refused: their file version stays verbatim (a
 * reference is never replaced by the gateway's value).
 */
export function fromLiveConfig(
  live: LiveConnectConfig,
  previousFile: ConnectConfigFile | null,
  opts: { keepInterfaceIds?: ReadonlySet<string>; name?: string } = {},
): ConnectConfigFile {
  const prev: JsonObject = previousFile ? clone(previousFile) : {};
  const keep = opts.keepInterfaceIds ?? new Set<string>();
  const prevIfaces = listOf(prev, 'Interfaces');
  const prevById = new Map(prevIfaces.map(i => [interfaceIdOf(i), i]));

  const interfaces: Json[] = [];
  const seen = new Set<string>();
  for (const iface of configInterfaces(live)) {
    const id = interfaceIdOf(iface);
    seen.add(id);
    if (keep.has(id) && prevById.has(id)) { interfaces.push(clone(prevById.get(id)!)); continue; }
    interfaces.push(mergeToFile(clone(iface), prevById.get(id)) ?? null);
  }
  // A refused interface the gateway never had stays in the file as it was.
  for (const id of keep) {
    if (!seen.has(id) && prevById.has(id)) interfaces.push(clone(prevById.get(id)!));
  }

  const out: JsonObject = {};
  out.$schema = CONNECT_FILE_SCHEMA;
  const nameKey = keyOf(prev, 'Name') ?? 'Name';
  const name = prev[nameKey] ?? opts.name ?? null;
  if (name !== null) out[nameKey] = name;
  const ifKey = keyOf(prev, 'Interfaces') ?? 'Interfaces';
  const miKey = keyOf(prev, 'Mirrors') ?? 'Mirrors';
  const maKey = keyOf(prev, 'Mappings') ?? 'Mappings';
  out[ifKey] = interfaces;
  out[miKey] = mergeToFile(clone(listOf(live as JsonObject, 'mirrors')), prev[miKey]) ?? [];
  out[maKey] = mergeToFile(clone(listOf(live as JsonObject, 'mappings')), prev[maKey]) ?? [];
  // Every other top-level key of the file survives (contract-documents-projects R5).
  for (const [k, v] of Object.entries(prev)) {
    if (k === '$schema' || k === nameKey || k === ifKey || k === miKey || k === maKey) continue;
    out[k] = v;
  }
  return out;
}

/** Serialise a file the way CONNECT writes one (2-space indent, trailing newline). */
export function serializeConnectFile(file: ConnectConfigFile): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify(file, null, 2)}\n`);
}

/** Does the file state exactly what `live` has, for every value it states? Logins and URL user-info ignored. */
function statedEqual(file: Json, live: Json): boolean {
  if (Array.isArray(file)) {
    if (!Array.isArray(live) || file.length !== live.length) return false;
    return file.every((x, i) => statedEqual(x, live[i]));
  }
  if (isObject(file)) {
    if (!isObject(live)) return false;
    for (const [k, v] of Object.entries(file)) {
      if (isLoginFieldName(k)) continue;
      if (findReference(v)) continue;
      const lk = keyOf(live, k);
      if (lk === undefined) {
        // A field the gateway does not know is foreign — it cannot differ.
        continue;
      }
      if (v === null) continue;
      if (!statedEqual(v, live[lk])) return false;
    }
    return true;
  }
  if (typeof file === 'string' && typeof live === 'string') {
    return stripUrlUserInfo(file) === stripUrlUserInfo(live);
  }
  if (file === null) return true;
  return file === live;
}

/**
 * Does the gateway already run what the file says?
 *
 * "Says": every value the file states equals the gateway's (logins, URL user-info and references
 * excepted), and the lists hold the same entries (interface ids, signals, mirrors, mappings). A field
 * the file does not state at all is not compared — the gateway holds a default for it.
 */
export function contentEquals(file: ConnectConfigFile, live: LiveConnectConfig): boolean {
  const pairs: Array<[string, string]> = [['Interfaces', 'interfaces'], ['Mirrors', 'mirrors'], ['Mappings', 'mappings']];
  for (const [fk, lk] of pairs) {
    const f = listOf(file, fk);
    const l = lk === 'interfaces' ? configInterfaces(live) : listOf(live as JsonObject, lk);
    if (!statedEqual(f, l)) return false;
  }
  return true;
}

/** Is the gateway empty (nothing to lose by loading)? */
export function liveIsEmpty(live: LiveConnectConfig): boolean {
  return configInterfaces(live).length === 0
    && listOf(live as JsonObject, 'mirrors').length === 0
    && listOf(live as JsonObject, 'mappings').length === 0;
}

/** One line that says how gateway and file differ — for the conflict dialog and the MCP answer. */
export function diffSummary(file: ConnectConfigFile, live: LiveConnectConfig): string {
  const fileIds = listOf(file, 'Interfaces').map(interfaceIdOf);
  const liveIds = configInterfaces(live).map(interfaceIdOf);
  const onlyFile = fileIds.filter(id => !liveIds.includes(id));
  const onlyLive = liveIds.filter(id => !fileIds.includes(id));
  const both = fileIds.filter(id => liveIds.includes(id));
  const liveById = new Map(configInterfaces(live).map(i => [interfaceIdOf(i), i]));
  const changed = both.filter((id) => {
    const f = listOf(file, 'Interfaces').find(i => interfaceIdOf(i) === id) ?? null;
    return !statedEqual(f, liveById.get(id) ?? null);
  });
  const parts: string[] = [];
  if (onlyFile.length) parts.push(`only in the file: ${onlyFile.join(', ')}`);
  if (onlyLive.length) parts.push(`only on the gateway: ${onlyLive.join(', ')}`);
  if (changed.length) parts.push(`different: ${changed.join(', ')}`);
  const fm = listOf(file, 'Mirrors').length + listOf(file, 'Mappings').length;
  const lm = listOf(live as JsonObject, 'mirrors').length + listOf(live as JsonObject, 'mappings').length;
  if (!statedEqual(listOf(file, 'Mirrors'), listOf(live as JsonObject, 'mirrors'))
    || !statedEqual(listOf(file, 'Mappings'), listOf(live as JsonObject, 'mappings'))) {
    parts.push(`bridges: ${fm} in the file, ${lm} on the gateway`);
  }
  return parts.length ? parts.join('; ') : 'settings differ';
}
