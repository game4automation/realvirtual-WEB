// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { AddrAdd, ModelChunk, MuEnvelope, MuInner, StateSnapshot } from './rv-mu-protocol';
import { MU_MODEL_LIMITS, MU_PRESENCE_LIMITS, PROTOCOL_VERSION } from './rv-mu-protocol';
import { isModelRevision, validModelChunk } from './rv-mu-model-data';

export type MuCodecErrorCode =
  | 'invalid-json' | 'invalid-version' | 'invalid-type' | 'invalid-field'
  | 'geometry-forbidden' | 'max-depth' | 'cyclic-value'
  | 'resync-required' | 'missing-address-table';

export class MuCodecError extends Error {
  constructor(public readonly code: MuCodecErrorCode, message: string) {
    super(message);
    this.name = 'MuCodecError';
  }
}

function invalid(path: string, expected: string): never {
  throw new MuCodecError('invalid-field', `${path}: expected ${expected}`);
}

function round(value: number, factor: number): number {
  if (!Number.isFinite(value)) invalid('number', 'a finite number');
  // Avoid overflow for finite values outside the range where rounding has an effect.
  const result = Math.abs(value) > Number.MAX_SAFE_INTEGER / factor
    ? value : Math.round(value * factor) / factor;
  return Object.is(result, -0) ? 0 : result;
}

/** rv-mu world poses and plan-2382 camera poses use glTF metres: 0.1 mm = 1e-4 m.
 * Callers must supply world poses, not node-local offsets under scaled CAD parents. */
export function roundPos(value: number): number { return round(value, 1e4); }
export function roundQuat(value: number): number { return round(value, 1e4); }
/** rv-drive.currentPosition uses physical mm for linear drives, degrees for rotary drives.
 * Keep these native units, rounding to 1e-3; no mm-to-m conversion belongs here. */
export function roundDrive(value: number): number { return round(value, 1e3); }

/** Intern full occurrence addresses, preserving their exact spelling and order. */
export class AddressTable {
  private readonly ids = new Map<string, number>();
  private readonly addresses: string[] = [];

  get size(): number { return this.addresses.length; }

  intern(address: string): number {
    if (typeof address !== 'string' || address.length === 0) invalid('address', 'a non-empty address');
    const existing = this.ids.get(address);
    if (existing !== undefined) return existing;
    const id = this.addresses.length;
    this.ids.set(address, id);
    this.addresses.push(address);
    return id;
  }

  getId(address: string): number | undefined { return this.ids.get(address); }
  has(address: string): boolean { return this.ids.has(address); }
  toArray(): string[] { return this.addresses.slice(); }
  clone(): AddressTable { return AddressTable.fromArray(this.addresses); }

  static fromArray(addresses: string[]): AddressTable {
    list(address)(addresses, '$.addr');
    const table = new AddressTable();
    for (const item of addresses) {
      if (table.has(item)) invalid('addr', 'unique full occurrence addresses');
      table.intern(item);
    }
    return table;
  }

  getAddress(id: number): string | undefined {
    return Number.isSafeInteger(id) && id >= 0 ? this.addresses[id] : undefined;
  }

  clear(): void {
    this.ids.clear();
    this.addresses.length = 0;
  }
}

/** One broadcast keyframe's address namespace, including reliable additions.
 * The Phase 4 publisher must intern new addresses, takePendingAdds(), and SEND the
 * resulting addr_add BEFORE encoding/sending a delta that uses them. hasPending
 * prevents the codec from silently emitting indices the receiver cannot know.
 * Receivers adopt snapshots/apply additions only after authentication and seq
 * acceptance; decoding alone never mutates the book. Targeted snapshots preserve
 * the broadcast basis and all existing indices. */
export class MuAddressBook {
  private addressTable = new AddressTable();
  private keyframe: number | undefined;
  private pending: AddrAdd['add'] = [];

  get baseKf(): number | undefined { return this.keyframe; }
  get table(): AddressTable { return this.addressTable; }
  get hasPending(): boolean { return this.pending.length > 0; }

  startKeyframe(kf: number): void {
    counter(kf, '$.kf');
    this.addressTable = new AddressTable();
    this.keyframe = kf;
    this.pending = [];
  }

  internForEncode(address: string): number {
    if (this.keyframe === undefined) {
      throw new MuCodecError('missing-address-table', 'Start a keyframe before interning addresses');
    }
    const known = this.addressTable.has(address);
    const i = this.addressTable.intern(address);
    if (!known) this.pending.push({ i, a: address });
    return i;
  }

  takePendingAdds(): AddrAdd['add'] {
    const result = this.pending;
    this.pending = [];
    return result;
  }

  adoptSnapshot(inner: StateSnapshot): void {
    const data = jsonData(inner);
    validateInner(data);
    if (data.type !== 'state_snapshot' || data.addr === undefined) {
      throw new MuCodecError('resync-required', 'A decoded snapshot address table is required');
    }
    const table = AddressTable.fromArray(data.addr);
    this.addressTable = table;
    this.keyframe = data.baseKf ?? data.kf;
    this.pending = [];
  }

  applyAddrAdd(inner: AddrAdd): void {
    const data = jsonData(inner);
    validateInner(data);
    if (data.type !== 'addr_add' || this.keyframe === undefined || data.baseKf !== this.keyframe) {
      throw new MuCodecError('resync-required', 'Address addition has no matching keyframe');
    }
    // Validate the entire batch before changing the receiver's table.
    const table = this.addressTable.clone();
    for (const { i, a } of data.add) {
      if (i !== table.size || table.has(a)) {
        throw new MuCodecError('resync-required', 'Address additions must append unique addresses contiguously');
      }
      table.intern(a);
    }
    this.addressTable = table;
  }
}

const MAX_DEPTH = 64;
const GEOMETRY_KEYS = ['geometry', 'vertices', 'isMesh', 'isObject3D'] as const;

/** Inspect before JSON.stringify can erase buffers or invoke a custom toJSON.
 * Clone plain data so serialisation cannot smuggle in content through accessors. */
function jsonData(value: unknown, path = '$', depth = 0, ancestors = new Set<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid(path, 'a finite number');
    return value;
  }
  if (typeof value !== 'object') invalid(path, 'JSON data');
  const tag = Object.prototype.toString.call(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer
    || (typeof Blob !== 'undefined' && value instanceof Blob)
    || ['[object ArrayBuffer]', '[object SharedArrayBuffer]', '[object Blob]', '[object File]'].includes(tag)
    || GEOMETRY_KEYS.some(key => key in value)) {
    throw new MuCodecError('geometry-forbidden', `${path}: geometry and binary data are forbidden`);
  }
  if (depth > MAX_DEPTH) throw new MuCodecError('max-depth', `${path}: maximum JSON depth exceeded`);
  if (ancestors.has(value)) throw new MuCodecError('cyclic-value', `${path}: cyclic JSON data`);
  const array = Array.isArray(value);
  if (!array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) {
    invalid(path, 'a plain JSON object');
  }
  ancestors.add(value);
  try {
    const result: Record<string, unknown> | unknown[] = array ? [] : Object.create(null);
    for (const key of Reflect.ownKeys(value)) {
      if (array && key === 'length') continue;
      if (typeof key !== 'string') invalid(path, 'string JSON keys');
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!('value' in descriptor)) invalid(`${path}.${key}`, 'a data property');
      if (!descriptor.enumerable) invalid(`${path}.${key}`, 'an enumerable JSON property');
      if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) {
        invalid(`${path}.${key}`, 'an array index');
      }
      // Undefined optional object fields have the usual JSON omission semantics.
      if (descriptor.value === undefined && !array) continue;
      (result as Record<string, unknown>)[key] = jsonData(descriptor.value, `${path}.${key}`, depth + 1, ancestors);
    }
    if (array && (result as unknown[]).length !== value.length) invalid(path, 'a dense JSON array');
    return result;
  } finally {
    ancestors.delete(value);
  }
}

type Validator = (value: unknown, path: string) => void;
type Fields = Record<string, Validator>;

const finite: Validator = (value, path) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) invalid(path, 'a finite number');
};
const counter: Validator = (value, path) => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(path, 'a non-negative safe integer');
};
const text: Validator = (value, path) => { if (typeof value !== 'string') invalid(path, 'a string'); };
const address: Validator = (value, path) => {
  if (typeof value !== 'string' || value.length === 0) invalid(path, 'a non-empty address');
};
const boolean: Validator = (value, path) => { if (typeof value !== 'boolean') invalid(path, 'a boolean'); };
const signalValue: Validator = (value, path) => {
  if (typeof value !== 'boolean' && typeof value !== 'string') finite(value, path);
};

function record(value: unknown, path: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(path, 'an object');
  return value as Record<string, unknown>;
}

function object(required: Fields, optional: Fields = {}): Validator {
  return (value, path) => {
    const item = record(value, path);
    for (const key of Object.keys(item)) {
      if (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key)) invalid(`${path}.${key}`, 'a recognised field');
    }
    for (const [key, validate] of Object.entries(required)) {
      if (!Object.hasOwn(item, key)) invalid(`${path}.${key}`, 'a required field');
      validate(item[key], `${path}.${key}`);
    }
    for (const [key, validate] of Object.entries(optional)) {
      if (Object.hasOwn(item, key)) validate(item[key], `${path}.${key}`);
    }
  };
}

function list(validate: Validator): Validator {
  return (value, path) => {
    if (!Array.isArray(value)) invalid(path, 'an array');
    for (let i = 0; i < value.length; i++) validate(value[i], `${path}[${i}]`);
  };
}

function tuple(length: number): Validator {
  return (value, path) => {
    if (!Array.isArray(value) || value.length !== length) invalid(path, `a ${length}-component tuple`);
    for (let i = 0; i < length; i++) finite(value[i], `${path}[${i}]`);
  };
}

function oneOf(...choices: string[]): Validator {
  return (value, path) => {
    if (typeof value !== 'string' || !choices.includes(value)) invalid(path, choices.join(' | '));
  };
}

const vec3 = tuple(3);
const quat = tuple(4);
const camera = object({ position: vec3, target: vec3, projection: oneOf('persp', 'ortho') },
  { up: vec3, fov: finite, zoom: finite });
const run = object({ running: boolean, paused: boolean, speed: finite, resetCount: counter }, { reachedSpeed: finite });
const signals = list(object({ name: text, value: signalValue }));
const doc: Validator = (value, path) => {
  const item = record(value, path);
  if (item.kind === 'url') {
    object({ kind: oneOf('url'), projectId: text, documentId: text, revision: text, url: text })(value, path);
  } else {
    object({ kind: oneOf('share', 'connect-blob'), revision: text, shareId: text, shareKeyId: text })(value, path);
  }
};

// ── Presence (plan-2620 P3): strict, bounded, no address table (full occurrence addresses) ──
const LIMITS = MU_PRESENCE_LIMITS;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const presenceId: Validator = (value, path) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > LIMITS.maxIdLength || CONTROL.test(value)) {
    invalid(path, 'a relay participant id');
  }
};
const coordinate: Validator = (value, path) => {
  finite(value, path);
  if (Math.abs(value as number) > LIMITS.maxCoordinate) invalid(path, 'a coordinate within ±10 km');
};
const position: Validator = (value, path) => {
  if (!Array.isArray(value) || value.length !== 3) invalid(path, 'a 3-component tuple');
  for (let i = 0; i < 3; i++) coordinate(value[i], `${path}[${i}]`);
};
const direction: Validator = (value, path) => {
  vec3(value, path);
  const [x, y, z] = value as number[];
  if (Math.abs(Math.hypot(x, y, z) - 1) > LIMITS.dirTolerance) invalid(path, 'a unit direction');
};
function bounded(validate: Validator, max: number): Validator {
  return (value, path) => {
    if (!Array.isArray(value) || value.length > max) invalid(path, `an array of at most ${max} entries`);
    list(validate)(value, path);
  };
}
const presenceAddress: Validator = (value, path) => {
  address(value, path);
  if ((value as string).length > LIMITS.maxAddressLength || CONTROL.test(value as string)) invalid(path, 'a bounded occurrence address');
};
const presenceSelection = bounded(presenceAddress, LIMITS.maxSelection);
const pose = object({ pos: position, dir: direction });
const displayName: Validator = (value, path) => {
  if (typeof value !== 'string' || [...value].length > LIMITS.maxNameLength || CONTROL.test(value)) invalid(path, 'a display name');
};
const colorHex: Validator = (value, path) => {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/.test(value)) invalid(path, 'a #rrggbb colour');
};
const modelRevision: Validator = (value, path) => { if (!isModelRevision(value)) invalid(path, 'a sha256 revision'); };
const modelHave: Validator = (value, path) => {
  if (!Number.isSafeInteger(value) || (value as number) < -1
    || (value as number) >= Math.ceil(MU_MODEL_LIMITS.maxPlainBytes / MU_MODEL_LIMITS.chunkBytes)) invalid(path, 'a bounded cumulative chunk index');
};
const modelAck = object({ rev: modelRevision, have: modelHave });
const peerSchema: Validator = (value, path) => {
  object({ v: finite, simTime: finite, type: text, selfId: presenceId }, { pose, selection: presenceSelection, model: modelAck })(value, path);
  const item = record(value, path);
  // Presence is always complete. Transfer observers send model only.
  if ((item.pose === undefined) !== (item.selection === undefined)
    || (item.pose === undefined && item.model === undefined)) invalid(path, 'complete presence or model-only state');
};
const modelChunkSchema: Validator = (value, path) => {
  object({ v: finite, simTime: finite, type: text, rev: modelRevision, index: counter, total: counter, byteLength: counter, bytes: text })(value, path);
  if (!validModelChunk(value as ModelChunk)) invalid(path, 'a bounded canonical model chunk');
};
const presenceSchemas = {
  peer_state: peerSchema,
  presence_pose: object({ v: finite, simTime: finite, type: text,
    poses: bounded(object({ id: presenceId, pos: position, dir: direction }), LIMITS.maxParticipants) }),
  presence_selection: object({ v: finite, simTime: finite, type: text, id: presenceId, rev: counter, selection: presenceSelection }),
  presence_roster: object({ v: finite, simTime: finite, type: text, members: bounded(object({
    id: presenceId, name: displayName, color: colorHex, role: oneOf('host', 'follower', 'observer'),
  }), LIMITS.maxParticipants) }),
} as const;

const header: Fields = { v: finite, simTime: finite, type: text };
function makeSchemas(wire: boolean): Record<MuInner['type'], Validator> {
  const ref = wire ? counter : address;
  const requiredTable: Fields = wire ? { addr: list(address) } : {};
  const optionalTable: Fields = wire ? {} : { addr: list(address) };
  const drive = (key: string) => list(object({ [key]: ref, p: finite, s: finite }));
  const mu = (key: string) => list(object({ k: counter, [key]: ref, pos: vec3, rot: quat }, { parent: ref }));
  return {
    // Snapshots retain a/src field names, but their values are mandatory short indices.
    state_snapshot: object({ ...header, kf: counter, doc, run, signals,
      ...requiredTable, drives: drive('a'), mus: mu('src'),
      preplaced: list(object({ a: ref, present: boolean }, { pos: vec3, rot: quat, parent: ref })) },
    { ...optionalTable, baseKf: counter, camera, selection: list(ref) }),
    mu_lifecycle: object({ ...header, baseKf: counter }, {
      spawned: list(object({ k: counter, [wire ? 'i' : 'src']: ref, pos: vec3, rot: quat })),
      removed: list(counter), preplacedRemoved: list(ref), preplacedRestored: list(ref),
    }),
    addr_add: object({ ...header, baseKf: counter, add: list(object({ i: counter, a: address })) }),
    signal_delta: object({ ...header, signals }),
    sim_state: object({ ...header, run }),
    drive_sync: object({ ...header, baseKf: counter, drives: drive(wire ? 'i' : 'a') }),
    mu_sync: object({ ...header, baseKf: counter, mus: mu(wire ? 'i' : 'src') }, {
      preplaced: list(object({ [wire ? 'i' : 'a']: ref, pos: vec3, rot: quat }, { parent: ref })),
    }),
    view_sync: object({ ...header, baseKf: counter }, { camera, selection: list(ref) }),
    // Presence carries full addresses on the wire too; it never touches the address book.
    ...presenceSchemas,
    model_chunk: modelChunkSchema,
  };
}

const schemas = makeSchemas(false);
const wireSchemas = makeSchemas(true);

export function validateInner(value: unknown): asserts value is MuInner {
  validateShape(value, schemas);
}

function validateShape(value: unknown, shapes: Record<MuInner['type'], Validator>): void {
  const item = record(value, '$');
  if (item.v !== PROTOCOL_VERSION) throw new MuCodecError('invalid-version', 'Expected protocol version 2');
  if (typeof item.type !== 'string' || !Object.hasOwn(shapes, item.type)) {
    throw new MuCodecError('invalid-type', 'Expected a v2 inner content type');
  }
  shapes[item.type as MuInner['type']](value, '$');
}

/** Transform only schema-validated reference fields. Delta a -> i and MuState/
 * spawned src -> i on the wire; snapshot a/src retain their names. Clone keys,
 * removed clone keys, signal names and document locators never enter the table. */
function mapReferences(
  data: Record<string, unknown>, map: (value: unknown) => string | number, encode: boolean,
): Record<string, unknown> {
  const result = { ...data };
  const snapshot = data.type === 'state_snapshot';
  const mapItems = (field: string, logicalKey: 'a' | 'src') => {
    if (data[field] === undefined) return;
    const wireKey = snapshot ? logicalKey : 'i';
    const from = encode ? logicalKey : wireKey;
    const to = encode ? wireKey : logicalKey;
    result[field] = (data[field] as unknown[]).map(value => {
      const item = { ...record(value, field) };
      const reference = map(item[from]);
      delete item[from];
      item[to] = reference;
      if (item.parent !== undefined) item.parent = map(item.parent);
      return item;
    });
  };
  // This order is the stable first-occurrence order for a fresh keyframe table.
  mapItems('drives', 'a');
  mapItems('mus', 'src');
  mapItems('preplaced', 'a');
  mapItems('spawned', 'src');
  for (const field of ['selection', 'preplacedRemoved', 'preplacedRestored']) {
    if (data[field] !== undefined) result[field] = (data[field] as unknown[]).map(map);
  }
  return result;
}

function requireBook(book: MuAddressBook | undefined, baseKf: number, encode: boolean): MuAddressBook {
  if (!book || book.baseKf === undefined) {
    throw new MuCodecError(encode ? 'missing-address-table' : 'resync-required', 'No address table is available');
  }
  if (baseKf !== book.baseKf) {
    throw new MuCodecError('resync-required', 'Message baseKf does not match the address table');
  }
  return book;
}

/** Round only spatial quantities, never numeric signals, times, keys or speeds. */
function roundContent(value: unknown, key = ''): unknown {
  if (Array.isArray(value)) {
    const rounding = key === 'rot' ? roundQuat
      : ['pos', 'position', 'target'].includes(key) ? roundPos : undefined;
    return value.map(item => rounding ? rounding(item as number) : roundContent(item));
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = Object.create(null);
    for (const [field, item] of Object.entries(value)) {
      result[field] = field === 'p' ? roundDrive(item as number) : roundContent(item, field);
    }
    return result;
  }
  return value;
}

/** JSON string ready for UTF-8 encoding by the crypto/transport layer. Snapshot
 * tables are self-contained; addressed deltas always need the broadcast book. */
export function encodeInner(inner: MuInner, book?: MuAddressBook, opts: { keyframe?: boolean } = {}): string {
  const data = jsonData(inner);
  validateInner(data);
  let wire: unknown = data;
  if (data.type === 'state_snapshot') {
    let table: AddressTable;
    let intern: (value: unknown) => number;
    if (book && opts.keyframe) {
      if (data.baseKf !== undefined && data.baseKf !== data.kf) {
        throw new MuCodecError('resync-required', 'A broadcast keyframe must name its own address basis');
      }
      book.startKeyframe(data.kf);
      table = book.table;
      intern = value => book.internForEncode(value as string);
    } else if (book) {
      if (data.baseKf === undefined) {
        throw new MuCodecError('resync-required', 'A targeted snapshot must name the current broadcast keyframe');
      }
      requireBook(book, data.baseKf, true);
      table = book.table;
      intern = value => {
        const i = table.getId(value as string);
        if (i === undefined) {
          throw new MuCodecError('resync-required', 'Intern snapshot addresses in the broadcast book first');
        }
        return i;
      };
    } else {
      table = new AddressTable();
      intern = value => table.intern(value as string);
    }
    wire = { ...mapReferences(record(data, '$'), intern, true), addr: table.toArray() };
    // These entries travel in the keyframe itself and need no addr_add.
    if (book && opts.keyframe) book.takePendingAdds();
  } else if (data.type === 'addr_add') {
    // The publisher already took the pending additions; do not apply them again.
    requireBook(book, data.baseKf, true);
  } else if ('baseKf' in data) {
    const current = requireBook(book, data.baseKf, true);
    wire = mapReferences(record(data, '$'), value => current.internForEncode(value as string), true);
    if (current.hasPending) {
      throw new MuCodecError('resync-required', 'Send pending addr_add entries before encoding an addressed delta');
    }
  }
  validateShape(wire, wireSchemas);
  return JSON.stringify(roundContent(wire));
}

export function decodeInner(json: string, book?: MuAddressBook): MuInner {
  if (typeof json !== 'string') throw new MuCodecError('invalid-json', 'Expected a JSON string');
  let parsed: unknown;
  try { parsed = JSON.parse(json); }
  catch { throw new MuCodecError('invalid-json', 'Invalid inner JSON'); }
  // Check the whole tree, then retain JSON.parse's ordinary object prototypes.
  jsonData(parsed);
  validateShape(parsed, wireSchemas);
  const data = record(parsed, '$');
  let table: AddressTable | undefined;
  if (data.type === 'state_snapshot') {
    table = AddressTable.fromArray(data.addr as string[]);
  } else if (data.type !== 'addr_add' && data.baseKf !== undefined) {
    table = requireBook(book, data.baseKf as number, false).table;
  }
  const activeTable = table;
  const logical = activeTable === undefined ? parsed : mapReferences(data, value => {
    const address = activeTable.getAddress(value as number);
    if (address === undefined) {
      throw new MuCodecError('resync-required', 'Short address is outside the current keyframe table');
    }
    return address;
  }, false);
  validateInner(logical);
  return logical;
}

/** Explicit allowlist: never spread an envelope supplied by a caller. The IV and
 * ciphertext are excluded; only the authenticated plaintext routing fields remain. */
export function relayVisibleHeader(env: MuEnvelope): Omit<MuEnvelope, 'iv' | 'ct'> {
  return {
    type: env.type, cls: env.cls, epoch: env.epoch, epochNo: env.epochNo, seq: env.seq,
    ...(env.stream === undefined ? {} : { stream: env.stream }),
    ...(env.target === undefined ? {} : { target: env.target }),
  };
}
