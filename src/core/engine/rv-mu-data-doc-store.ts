// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { clearProblem, reportProblem } from '../hmi/problems-store';
import {
  MU_DATA_FIELD_TYPE_CONFLICT, MU_DATA_INVALID_FIELDS, MU_DATA_TYPE_MISMATCH, MU_DATA_UNKNOWN_FIELD,
  isMUDataValue, validateMUDataFields,
  type MUDataField, type MUDataType, type MUDataValue,
} from './rv-mu-data-types';
import {
  canonicalMuDataText, isForbiddenMuDataKey, isWellFormedMuDataText,
  MU_DATA_MAX_BYTES, MU_DATA_TOTAL_MAX_BYTES,
  type MUDataCanonicalTextResult, type MUDataDocumentConfig, type MUDataJson, type MUDataPath,
} from './rv-mu-data-doc-types';
import { deleteAtPath, getAtPath, parseMuDataPath, setAtPath } from './rv-mu-data-path';
import type { MuIdentity } from '../sim-mu-lifecycle';

const NO_FIELDS: readonly Readonly<MUDataField>[] = Object.freeze([]);
const ROOT_PATH: MUDataPath = Object.freeze([]);
const NO_LABEL_PATHS: readonly MUDataPath[] = Object.freeze([]);
// Bound synchronous listener cascades while allowing short dependent write chains.
const MAX_REENTRANT_WRITES = 64;
let storeSequence = 0;

export const MU_DATA_DOCUMENT_PROBLEM_CODES = Object.freeze({
  limit: 'mu-data-limit', value: 'mu-data-value', path: 'mu-data-path', reentrant: 'mu-data-reentrant-limit',
});

export interface MUDataLoadIssue { code: string; detail: string }

/** Read authored inputs without repairing or replacing their stored text. */
export function loadMuDataDocumentConfig(config: MUDataDocumentConfig, fields = config.Fields): {
  value: Record<string, MUDataJson>;
  labelPaths: readonly MUDataPath[]; issues: MUDataLoadIssue[]; bytes: number; rejectedFields: boolean;
} {
  const issues: MUDataLoadIssue[] = [];
  let value: Record<string, MUDataJson> = Object.create(null);
  try {
    const text = config.Data === undefined ? '{}' : config.Data;
    if (typeof text !== 'string') throw new TypeError('Data must be JSON text.');
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      issues.push({ code: MU_DATA_DOCUMENT_PROBLEM_CODES.path, detail: 'Data must contain a JSON object.' });
    } else {
      const encoded = canonicalMuDataText(parsed);
      if (encoded.ok) value = parsed as Record<string, MUDataJson>;
      else issues.push({ code: encoded.code, detail: encoded.reason });
    }
  } catch { issues.push({ code: 'mu-data-path', detail: 'Data contains invalid JSON; this MU starts with an empty Data object.' }); }
  const fieldsOnly = Object.keys(value).length === 0;
  for (const field of fields) {
    if (Object.hasOwn(value, field.Name)) {
      issues.push({ code: MU_DATA_INVALID_FIELDS, detail: `Data and Fields both declare "${field.Name}"; Fields takes precedence.` });
      delete value[field.Name];
    }
    if (field.Default != null) Object.defineProperty(value, field.Name, {
      value: field.Default, enumerable: true, writable: true, configurable: true,
    });
  }
  let encoded = encodeMuDataDocument(fields, value);
  const rejectedFields = !encoded.ok && fieldsOnly;
  if (!encoded.ok) {
    issues.push({ code: encoded.code, detail: encoded.reason });
    value = Object.create(null);
    encoded = { ok: true, text: '{}', bytes: 2 };
  }
  const labelPaths: MUDataPath[] = [];
  const authoredPaths = config.LabelPaths === undefined ? [] : config.LabelPaths;
  if (!Array.isArray(authoredPaths)) {
    issues.push({ code: 'mu-data-path', detail: 'LabelPaths must be a list of JSON paths.' });
  } else if (authoredPaths.length > 6) {
    issues.push({ code: 'mu-data-limit', detail: 'LabelPaths must contain at most 6 paths.' });
  } else for (const text of authoredPaths) {
    const parsed = typeof text === 'string' ? parseMuDataPath(text) : undefined;
    if (!parsed?.ok) issues.push({ code: 'mu-data-path', detail: 'LabelPaths contains an invalid JSON path.' });
    else labelPaths.push(Object.freeze([...parsed.segments]));
  }
  return { value, labelPaths: labelPaths.length ? Object.freeze(labelPaths) : NO_LABEL_PATHS, issues, bytes: encoded.bytes, rejectedFields };
}

interface ProblemCache {
  /** Bit 1 = unknown field, bit 2 = type mismatch; keys are existing field strings. */
  flags: Map<string, number>;
  causes?: Set<string>;
  ids: string[];
  reports?: MUDataProblemSnapshot[];
}

export interface MUDataProblemSnapshot {
  field: string; code: string; writer: string; detail: string;
}

type Representation = { kind: 'text'; canonical: string } | { kind: 'value'; value: MUDataJson };
interface MUDataEntry {
  fields: readonly Readonly<MUDataField>[];
  authoredFields: readonly Readonly<MUDataField>[];
  index: Map<string, Readonly<MUDataField>>;
  paths: Map<string, MUDataPath>;
  document: Representation;
  dirty: boolean;
  bytes: number;
  problems: ProblemCache;
  labelPaths: readonly MUDataPath[];
}

export type MUDataChangeListener = (id: number, field: string, value: MUDataValue, writer: string, identity?: MuIdentity) => void;
export interface MUDataDocumentChange {
  readonly id: number;
  readonly generation?: number;
  readonly path: MUDataPath;
  readonly changed: boolean;
  readonly writer: string;
}
export type MUDataDocumentChangeListener = (change: MUDataDocumentChange) => void;

interface ChangeSubscription {
  callback: MUDataChangeListener;
  active: boolean;
  sequence: number;
  next: ChangeSubscription | null;
}

export interface MUDataDocumentSnapshot {
  readonly id: number;
  readonly generation?: number;
  readonly template?: string | null;
  readonly canonical: string;
  readonly fields: readonly Readonly<MUDataField>[];
  readonly authoredFields?: readonly Readonly<MUDataField>[];
  readonly labelPaths?: readonly MUDataPath[];
}
export type MUDataSnapshot = readonly MUDataDocumentSnapshot[];

export interface MUDataFindResult {
  matches: { muId: number; id?: number; generation?: number; value: MUDataJson }[];
  total: number;
  truncated: boolean;
}

export interface MUDataDeclarationSnapshot {
  name: string; type: MUDataType; default: MUDataValue | null; owners: string[];
}

export interface MUDataPreparedState {
  entries: Map<number, MUDataEntry>;
  declarations: Map<string, { field: Readonly<MUDataField>; owners: Set<string> }>;
  identities: Map<number, number>;
  templates: Map<number, string | null>;
  totalBytes: number;
  problems: ReadonlyMap<number, readonly MUDataProblemSnapshot[]>;
}

/** UTF-8 size without constructing an encoder or a byte array on scalar writes. */
function utf8Bytes(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit < 0x80) bytes++;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length
      && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff) { bytes += 4; i++; }
    else bytes += 3;
  }
  return bytes;
}

/** Results are detached; callers cannot mutate a document outside the write API. */
function copyJson(value: MUDataJson): MUDataJson {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const result: MUDataJson[] = [];
    for (let i = 0; i < value.length; i++) result.push(copyJson(value[i]));
    return result;
  }
  const result: Record<string, MUDataJson> = {};
  for (const key in value) if (Object.hasOwn(value, key)) {
    if (isForbiddenMuDataKey(key)) {
      Object.defineProperty(result, key, { value: copyJson(value[key]), enumerable: true, writable: true, configurable: true });
    } else result[key] = copyJson(value[key]);
  }
  return result;
}

function equalJson(a: MUDataJson | undefined, b: MUDataJson | undefined): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(b, key) || !equalJson((a as Record<string, MUDataJson>)[key], (b as Record<string, MUDataJson>)[key])) return false;
  }
  return true;
}

/** Lazy runtime implementation; the eager access seam imports its types only. */
export class MUDataDocumentStore {
  private entries = new Map<number, MUDataEntry>();
  private identities = new Map<number, number>();
  private templates = new Map<number, string | null>();
  private liveVisitor: ((visit: (id: number) => void) => void) | null = null;
  private readonly missingProblems = new Map<number, ProblemCache>();
  private declarations = new Map<string, { field: Readonly<MUDataField>; owners: Set<string> }>();
  private first: ChangeSubscription | null = null;
  private last: ChangeSubscription | null = null;
  private sequence = 0;
  private readonly documentListeners = new Set<MUDataDocumentChangeListener>();
  private readonly membershipListeners = new Set<(id: number | null) => void>();
  private delivering = false;
  private membershipDepth = 0;
  private reentrantWrites = 0;
  private reentrantReported = false;
  private readonly pending: Array<() => void> = [];
  private readonly listenerFailures = new WeakSet<object>();
  private totalBytes = 0;
  private parses = 0;
  private snapshotSerializations = 0;
  private fullCanonicalizations = 0;
  private readonly budgetProblem = `mu-data-limit:store-total:${storeSequence++}`;
  private budgetReported = false;

  constructor(private readonly forEachLiveMU: (visit: (id: number) => void) => void = () => {}) {}

  /** An alternate logical membership source; rendering is never required. */
  useLiveVisitor(visit: (callback: (id: number) => void) => void): () => void {
    this.liveVisitor = visit;
    return () => { if (this.liveVisitor === visit) this.liveVisitor = null; };
  }

  track(identity: MuIdentity, template: string | null = null): void {
    this.delete(identity.id);
    this.identities.set(identity.id, identity.generation);
    this.templates.set(identity.id, template);
  }

  retire(identity: MuIdentity): void {
    this.identity(identity.id, identity.generation);
    this.delete(identity.id);
    this.identities.delete(identity.id); this.templates.delete(identity.id);
  }

  identity(id: number, generation?: number): MuIdentity {
    const current = this.identities.get(id) ?? (this.liveVisitor ? undefined : this.entries.has(id) ? 0 : undefined);
    if (generation !== undefined && (current !== generation || !Number.isSafeInteger(generation))) {
      throw new Error(`mu-data-stale-handle: MU ${id}, generation ${generation}`);
    }
    return { id, generation: current ?? 0 };
  }

  get deliveringChanges(): boolean { return this.delivering || this.membershipDepth > 0; }
  get identityTracked(): boolean { return this.liveVisitor !== null; }
  /** While identities are tracked (DES): whether `id` names a live MU of the run; false once it is retired. */
  isLive(id: number): boolean { return this.identities.has(id); }

  /** Detached state preparation; swapping it later needs no parsing or callbacks. */
  prepareState(docs: MUDataSnapshot, declared: readonly MUDataDeclarationSnapshot[], live: readonly MuIdentity[], values?: ReadonlyMap<number, MUDataJson>, problems: MUDataPreparedState['problems'] = new Map()): MUDataPreparedState {
    const entries = new Map<number, MUDataEntry>(), templates = new Map<number, string | null>();
    let totalBytes = 0;
    for (const doc of docs) {
      const entry = this.makeEntry(doc.fields, { kind: 'value', value: values?.has(doc.id) ? values.get(doc.id)! : JSON.parse(doc.canonical) }, utf8Bytes(doc.canonical));
      entry.authoredFields = doc.authoredFields ?? entry.fields;
      entry.labelPaths = doc.labelPaths ?? NO_LABEL_PATHS;
      entries.set(doc.id, entry); templates.set(doc.id, doc.template ?? null); totalBytes += entry.bytes;
    }
    const declarations = new Map(declared.map(d => [d.name, {
      field: Object.freeze({ Name: d.name, Type: d.type, Default: d.default, ShowOnLabel: false }), owners: new Set(d.owners),
    }]));
    return { entries, declarations, identities: new Map(live.map(mu => [mu.id, mu.generation])), templates, totalBytes, problems };
  }

  replaceState(state: MUDataPreparedState): void {
    for (const entry of this.entries.values()) this.clearReported(entry.problems);
    for (const cache of this.missingProblems.values()) this.clearReported(cache);
    this.missingProblems.clear();
    this.entries = state.entries; this.declarations = state.declarations;
    this.identities = state.identities; this.templates = state.templates; this.totalBytes = state.totalBytes;
    this.checkBudget();
    for (const [id, reports] of state.problems) for (const p of reports) this.report(id, p.field, p.code, p.writer, p.detail);
  }

  /** Documentless MUs keep their diagnostics when resumed in a fresh instance. */
  bareProblems(id: number): readonly MUDataProblemSnapshot[] {
    return this.missingProblems.get(id)?.reports?.map(p => ({ ...p })) ?? [];
  }

  templateFor(id: number): string | null { return this.templates.get(id) ?? null; }

  declarationSnapshot(): MUDataDeclarationSnapshot[] {
    return [...this.declarations].map(([name, d]) => ({ name, type: d.field.Type, default: d.field.Default ?? null, owners: [...d.owners] }));
  }

  /** Cold lifecycle notifications; null means the entire store was cleared. */
  onMembershipChange(callback: (id: number | null) => void): () => void {
    this.membershipListeners.add(callback);
    return () => { this.membershipListeners.delete(callback); };
  }

  private notifyMembership(id: number | null): void {
    this.membershipDepth++;
    try {
      for (const callback of [...this.membershipListeners]) {
        try { callback(id); } catch (error) { this.reportListener(callback, error); }
      }
    } finally { this.membershipDepth--; }
  }

  get size(): number { return this.entries.size; }

  /** Cold path: validate and copy both field metadata and primitive start values. */
  initialize(id: number, config: MUDataDocumentConfig): boolean {
    this.delete(id);
    const configIssue = validateMUDataFields(config.Fields);
    if (configIssue) {
      this.report(id, 'Fields', configIssue.code, 'MUData', configIssue.detail);
      return false;
    }
    const fields = config.Fields.slice();
    for (const { field, owners } of this.declarations.values()) {
      const existing = fields.find(f => f.Name === field.Name);
      if (existing && existing.Type !== field.Type) {
        this.report(id, field.Name, MU_DATA_FIELD_TYPE_CONFLICT, [...owners].join(", "));
        return false;
      }
      if (!existing) fields.push(field);
    }
    const issue = validateMUDataFields(fields);
    if (issue) {
      this.report(id, 'Fields', issue.code, 'MUData', issue.detail);
      return false;
    }
    const loaded = loadMuDataDocumentConfig(config, fields);
    if (loaded.rejectedFields) {
      for (const [index, problem] of loaded.issues.entries()) this.report(id, `load:${index}`, problem.code, 'MUData', problem.detail);
      return false;
    }
    const value = loaded.value;
    const entry = this.makeEntry(fields, { kind: 'value', value }, loaded.bytes);
    entry.authoredFields = Object.freeze(entry.fields.filter(f => config.Fields.some(authored => authored.Name === f.Name)));
    entry.labelPaths = loaded.labelPaths;
    this.entries.set(id, entry);
    for (const [index, issue] of loaded.issues.entries()) this.report(id, `load:${index}`, issue.code, 'MUData', issue.detail);
    this.totalBytes += entry.bytes;
    this.checkBudget();
    this.notifyMembership(id);
    return true;
  }

  /** No template is needed when runtime code declared fields for this engine. */
  initializeRuntime(id: number): boolean {
    return this.declarations.size > 0 && this.initialize(id, { Fields: [] });
  }

  private makeEntry(fields: readonly Readonly<MUDataField>[], document: Representation, bytes: number): MUDataEntry {
    const metadata = Object.freeze(fields.map(f => Object.freeze({ Name: f.Name, Type: f.Type, Default: f.Default, ShowOnLabel: f.ShowOnLabel })));
    return {
      fields: metadata, authoredFields: metadata, index: new Map(metadata.map(f => [f.Name, f])),
      paths: new Map(metadata.map(f => [f.Name, Object.freeze([f.Name])])),
      document, dirty: false, bytes, problems: { flags: new Map(), ids: [] }, labelPaths: NO_LABEL_PATHS,
    };
  }

  private materialize(entry: MUDataEntry): MUDataJson {
    if (entry.document.kind === 'text') {
      const value = JSON.parse(entry.document.canonical) as MUDataJson;
      this.parses++;
      entry.document = { kind: 'value', value };
    }
    return entry.document.value;
  }

  private path(entry: MUDataEntry, path: string | MUDataPath): MUDataPath | undefined {
    if (typeof path !== 'string') return path;
    const field = entry.paths.get(path);
    if (field) return field;
    const parsed = parseMuDataPath(path);
    return parsed.ok ? parsed.segments : undefined;
  }

  get(id: number, path: string | MUDataPath, generation?: number): MUDataJson | undefined {
    this.identity(id, generation);
    const entry = this.entries.get(id);
    if (!entry) return undefined;
    const value = this.materialize(entry);
    // Existing declarations may use names which the new path grammar forbids.
    if (typeof path === 'string' && entry.index.has(path)) {
      return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, path) ? copyJson(value[path]) : undefined;
    }
    const segments = this.path(entry, path);
    const result = segments && getAtPath(value, segments);
    return result === undefined ? undefined : copyJson(result);
  }

  has(id: number, path: string | MUDataPath, generation?: number): boolean {
    this.identity(id, generation);
    const entry = this.entries.get(id);
    if (!entry) return false;
    const segments = this.path(entry, path);
    if (!segments) return false;
    const value = this.materialize(entry);
    if (typeof path === 'string' && entry.index.has(path)) {
      return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, path);
    }
    return getAtPath(value, segments) !== undefined;
  }

  set(id: number, path: string | MUDataPath, value: unknown, writer: string, generation?: number): boolean {
    this.identity(id, generation);
    if (!this.admitWrite(id, writer)) return false;
    const entry = this.entries.get(id);
    if (!entry) {
      if (typeof path === 'string') this.report(id, path, MU_DATA_UNKNOWN_FIELD, writer);
      return false;
    }
    const segments = this.path(entry, path);
    if (!segments) return false;
    if (segments.length === 1 && typeof segments[0] === 'string') {
      if (typeof path !== 'string' && isForbiddenMuDataKey(segments[0])) return false;
      const field = entry.index.get(segments[0]);
      if (field) return this.setScalar(id, entry, field, value, writer);
    }
    const before = this.valueForWrite(entry);
    if (segments.length === 0) this.fullCanonicalizations++;
    const updated = setAtPath(before, segments, value, entry.bytes);
    if (!updated.ok) {
      if (updated.code === 'mu-data-limit') this.report(id, 'document-size', updated.code, writer, updated.reason);
      return false;
    }
    return this.commit(id, entry, before, updated.value, updated.changedPath, writer, entry.bytes + updated.byteDelta);
  }

  /** The original one-field entry point accepts declared fields only. */
  setField(id: number, field: string, value: unknown, writer = 'MUData', generation?: number): boolean {
    this.identity(id, generation);
    if (!this.admitWrite(id, writer)) return false;
    const entry = this.entries.get(id);
    if (!entry?.index.has(field)) {
      this.report(id, field, MU_DATA_UNKNOWN_FIELD, writer);
      return false;
    }
    return this.setScalar(id, entry, entry.index.get(field)!, value, writer);
  }

  /** Parse speculatively: rejected writes preserve even the stored representation. */
  private valueForWrite(entry: MUDataEntry): MUDataJson {
    if (entry.document.kind === 'value') return entry.document.value;
    this.parses++;
    return JSON.parse(entry.document.canonical) as MUDataJson;
  }

  private setScalar(id: number, entry: MUDataEntry, field: Readonly<MUDataField>, value: unknown, writer: string): boolean {
    if (!isMUDataValue(field.Type, value)) {
      this.report(id, field.Name, MU_DATA_TYPE_MISMATCH, writer);
      return false;
    }
    if (typeof value === 'number' && (!Number.isFinite(value) || (Number.isInteger(value) && Math.abs(value) > 2 ** 53))) return false;
    if (typeof value === 'string' && !isWellFormedMuDataText(value)) return false;
    if (Object.is(value, -0)) value = 0;
    const root = this.valueForWrite(entry);
    if (root === null || typeof root !== 'object' || Array.isArray(root)) return false;
    const previous = Object.hasOwn(root, field.Name) ? root[field.Name] : undefined;
    const encoded = JSON.stringify(value)!;
    let bytes = entry.bytes + utf8Bytes(encoded);
    if (previous === undefined) bytes += utf8Bytes(JSON.stringify(field.Name)) + 1 + (entry.bytes === 2 ? 0 : 1);
    else bytes -= utf8Bytes(JSON.stringify(previous));
    if (bytes > MU_DATA_MAX_BYTES) {
      this.report(id, 'document-size', 'mu-data-limit', writer, 'Maximum canonical JSON size is 4096 UTF-8 bytes.');
      return false;
    }
    // Scalars live directly in the single document, without per-read wrappers.
    if (!Object.hasOwn(root, field.Name) && isForbiddenMuDataKey(field.Name)) {
      Object.defineProperty(root, field.Name, { value, enumerable: true, writable: true, configurable: true });
    } else root[field.Name] = value as MUDataValue;
    if (entry.document.kind === 'text') entry.document = { kind: 'value', value: root };
    this.totalBytes += bytes - entry.bytes;
    entry.bytes = bytes;
    entry.dirty = true;
    this.checkBudget();
    this.notify(id, entry.paths.get(field.Name)!, previous !== value, writer, field.Name, value as MUDataValue);
    return true;
  }

  private validateFields(entry: MUDataEntry, value: MUDataJson): boolean {
    if (entry.fields.length === 0) return true;
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    for (const field of entry.fields) {
      if (Object.hasOwn(value, field.Name) && !isMUDataValue(field.Type, value[field.Name])) return false;
    }
    return true;
  }

  private commit(id: number, entry: MUDataEntry, before: MUDataJson, value: MUDataJson, path: MUDataPath, writer: string, bytes: number): boolean {
    if (!this.validateFields(entry, value)) return false;
    const changed = !equalJson(before, value);
    entry.document = { kind: 'value', value };
    entry.dirty = true;
    this.totalBytes += bytes - entry.bytes;
    entry.bytes = bytes;
    this.checkBudget();
    const name = path.length === 1 && typeof path[0] === 'string' ? path[0] : undefined;
    const scalar = name === undefined ? undefined : getAtPath(value, path);
    this.notify(id, path, changed, writer, name, scalar);
    return true;
  }

  fields(id: number, generation?: number): readonly Readonly<MUDataField>[] { this.identity(id, generation); return this.entries.get(id)?.fields ?? NO_FIELDS; }

  labelPaths(id: number): readonly MUDataPath[] { return this.entries.get(id)?.labelPaths ?? NO_LABEL_PATHS; }

  /** Positional arguments avoid allocating an event object for every write. */
  onChange(callback: MUDataChangeListener): () => void {
    const sub: ChangeSubscription = { callback, active: true, sequence: this.sequence++, next: null };
    if (this.last) this.last.next = sub;
    else this.first = sub;
    this.last = sub;
    return () => {
      if (!sub.active) return;
      sub.active = false;
      let previous: ChangeSubscription | null = null;
      for (let current = this.first; current; current = current.next) {
        if (current === sub) {
          if (previous) previous.next = current.next;
          else this.first = current.next;
          if (this.last === current) this.last = previous;
          return;
        }
        previous = current;
      }
    };
  }

  onDocumentChange(callback: MUDataDocumentChangeListener): () => void {
    this.documentListeners.add(callback);
    return () => { this.documentListeners.delete(callback); };
  }

  private notify(id: number, path: MUDataPath, changed: boolean, writer: string, field?: string, value?: MUDataJson): void {
    const identity = this.liveVisitor ? this.identity(id) : undefined;
    if (this.delivering) {
      this.pending.push(() => this.deliver(id, path, changed, writer, field, value, identity));
      return;
    }
    this.delivering = true;
    this.reentrantWrites = 0;
    this.reentrantReported = false;
    try {
      this.deliver(id, path, changed, writer, field, value, identity);
      while (this.pending.length) this.pending.shift()!();
    }
    finally { this.delivering = false; }
  }

  private admitWrite(id: number, writer: string): boolean {
    if (!this.delivering) return true;
    if (this.reentrantWrites < MAX_REENTRANT_WRITES) { this.reentrantWrites++; return true; }
    if (!this.reentrantReported) {
      this.reentrantReported = true;
      this.report(id, 'delivery-cascade', MU_DATA_DOCUMENT_PROBLEM_CODES.reentrant, writer,
        `Stopped a change-listener cascade after ${MAX_REENTRANT_WRITES} reentrant writes.`);
    }
    return false;
  }

  private deliver(id: number, path: MUDataPath, changed: boolean, writer: string, field?: string, value?: MUDataJson, identity?: MuIdentity): void {
    const end = this.sequence;
    const listeners = this.documentListeners.size > 0 ? [...this.documentListeners] : undefined;
    if (changed && field !== undefined && value !== undefined && value !== null && typeof value !== 'object') {
      for (let sub = this.first; sub && sub.sequence < end;) {
        const next = sub.next;
        if (sub.active) {
          try {
            if (identity) sub.callback(id, field, value, writer, identity);
            else sub.callback(id, field, value, writer);
          } catch (error) { this.reportListener(sub.callback, error); }
        }
        sub = next;
      }
    }
    if (listeners) {
      const event = Object.freeze({ id, ...identity, path: Object.freeze([...path]), changed, writer });
      for (const callback of listeners) if (this.documentListeners.has(callback)) {
        try { callback(event); } catch (error) { this.reportListener(callback, error); }
      }
    }
  }

  private reportListener(callback: object, error: unknown): void {
    if (this.listenerFailures.has(callback)) return;
    this.listenerFailures.add(callback);
    console.warn('[mu-data] change listener failed:', error);
  }

  delete(id: number): void;
  delete(id: number, path: string | MUDataPath, writer?: string, generation?: number): boolean;
  delete(id: number, path?: string | MUDataPath, writer = 'MUData', generation?: number): boolean | void {
    this.identity(id, generation);
    if (path !== undefined && !this.admitWrite(id, writer)) return false;
    const entry = this.entries.get(id);
    if (path !== undefined) {
      if (!entry) return false;
      const segments = this.path(entry, path);
      if (!segments) return false;
      const before = this.valueForWrite(entry);
      const updated = deleteAtPath(before, segments);
      return updated.ok && this.commit(id, entry, before, updated.value, updated.changedPath, writer, entry.bytes + updated.byteDelta);
    }
    if (entry) {
      this.clearReported(entry.problems);
      this.totalBytes -= entry.bytes;
    }
    const missing = this.missingProblems.get(id);
    if (missing) this.clearReported(missing);
    this.entries.delete(id);
    this.missingProblems.delete(id);
    this.checkBudget();
    if (entry) this.notifyMembership(id);
  }

  clear(): void {
    for (const entry of this.entries.values()) this.clearReported(entry.problems);
    for (const cache of this.missingProblems.values()) this.clearReported(cache);
    this.entries.clear();
    this.identities.clear(); this.templates.clear();
    this.missingProblems.clear();
    this.totalBytes = 0;
    this.checkBudget();
    this.notifyMembership(null);
    // Subscribers belong to the feature lifetime, and survive a simulation reset.
  }

  /** Model teardown differs from simulation reset: no declaration crosses models. */
  clearModel(): void {
    this.declarations.clear();
    this.clear();
  }

  /** Retire only runtime-owned fields; authored fields of the same name remain. */
  releaseDeclarations(origin: string): void {
    if (!this.admitWrite(-1, origin)) return;
    const names = new Set<string>();
    for (const [name, declaration] of this.declarations) {
      if (declaration.owners.delete(origin) && declaration.owners.size === 0) {
        names.add(name); this.declarations.delete(name);
      }
    }
    if (names.size === 0) return;
    const changes: [number, boolean][] = [];
    for (const [id, entry] of this.entries) {
      const removed = entry.fields.filter(f => names.has(f.Name) && !entry.authoredFields.some(a => a.Name === f.Name));
      if (removed.length === 0) continue;
      let value = this.valueForWrite(entry), bytes = entry.bytes;
      let changed = false;
      for (const field of removed) {
        const deleted = deleteAtPath(value, [field.Name]);
        if (deleted.ok) { value = deleted.value; bytes += deleted.byteDelta; changed = true; }
      }
      const next = this.makeEntry(entry.fields.filter(f => !removed.includes(f)), { kind: 'value', value }, bytes);
      next.authoredFields = entry.authoredFields;
      next.labelPaths = entry.labelPaths; next.problems = entry.problems;
      next.dirty = entry.dirty || changed;
      this.totalBytes += next.bytes - entry.bytes;
      this.entries.set(id, next); changes.push([id, changed]);
    }
    const problems = this.missingProblems.get(-1);
    if (problems) {
      problems.ids = problems.ids.filter(id => {
        const name = id.slice(id.lastIndexOf(':') + 1);
        if (!names.has(name)) return true;
        clearProblem(id); problems.flags.delete(name); return false;
      });
      if (problems.ids.length === 0) this.missingProblems.delete(-1);
    }
    this.checkBudget();
    for (const [id, changed] of changes) { this.notifyMembership(id); this.notify(id, ROOT_PATH, changed, origin); }
  }

  /** Model declarations survive reset and also apply to future logical spawns. */
  declareField(name: string, type: MUDataType, defaultValue: MUDataValue | null | undefined, origin: string): boolean {
    if (!this.admitWrite(-1, origin)) return false;
    defaultValue ??= null;
    const previous = this.declarations.get(name);
    if (previous) {
      if (previous.field.Type === type && previous.field.Default === defaultValue) {
        previous.owners.add(origin);
        return true;
      }
      this.report(-1, name, MU_DATA_FIELD_TYPE_CONFLICT, origin, `Conflicting runtime declaration of "${name}" from "${origin}"; first declared by "${[...previous.owners].join(", ")}".`);
      return false;
    }
    const field = { Name: name, Type: type, Default: defaultValue, ShowOnLabel: false };
    const issue = validateMUDataFields([...this.declarations.values()].map(d => d.field).concat(field));
    if (issue || isForbiddenMuDataKey(name)) {
      this.report(-1, name, issue?.code ?? MU_DATA_INVALID_FIELDS, origin, issue?.detail ?? 'Prototype keys cannot be declared at runtime.');
      return false;
    }
    const defaultText = defaultValue == null ? undefined : canonicalMuDataText(defaultValue);
    if (defaultText && !defaultText.ok) return false;
    const prepared: [number, MUDataEntry, boolean][] = [];
    // The transport facade owns live membership, including MUs without data components.
    const candidates = new Map(this.entries);
    (this.liveVisitor ?? this.forEachLiveMU)(id => {
      if (!candidates.has(id)) {
        const fields = [...this.declarations.values()].map(d => d.field);
        const loaded = loadMuDataDocumentConfig({ Fields: [] }, fields);
        const entry = this.makeEntry(fields, { kind: 'value', value: loaded.value }, loaded.bytes);
        entry.authoredFields = NO_FIELDS;
        candidates.set(id, entry);
      }
    });
    for (const [id, entry] of candidates) {
      const existing = entry.index.get(name);
      if (existing) {
        if (existing.Type === type) continue;
        this.report(id, name, MU_DATA_FIELD_TYPE_CONFLICT, origin);
        return false;
      }
      const fields = [...entry.fields, field];
      const invalid = validateMUDataFields(fields);
      if (invalid) { this.report(id, name, invalid.code, origin, invalid.detail); return false; }
      const before = this.valueForWrite(entry);
      const value = copyJson(before);
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
      let bytes = entry.bytes;
      if (Object.hasOwn(value, name)) {
        if (!isMUDataValue(type, value[name])) { this.report(id, name, MU_DATA_FIELD_TYPE_CONFLICT, origin); return false; }
      } else if (defaultValue != null && defaultText?.ok) {
        bytes += utf8Bytes(JSON.stringify(name)) + 1 + defaultText.bytes + (entry.bytes === 2 ? 0 : 1);
        value[name] = defaultValue;
      }
      if (bytes > MU_DATA_MAX_BYTES) {
        this.report(id, 'document-size', 'mu-data-limit', origin, 'Maximum canonical JSON size is 4096 UTF-8 bytes.');
        return false;
      }
      const next = this.makeEntry(fields, { kind: 'value', value }, bytes);
      next.authoredFields = entry.authoredFields;
      next.labelPaths = entry.labelPaths;
      const changed = !equalJson(before, value);
      next.dirty = entry.dirty || changed;
      next.problems = entry.problems;
      prepared.push([id, next, changed]);
    }
    this.declarations.set(name, { field: Object.freeze(field), owners: new Set([origin]) });
    for (const [id, entry] of prepared) {
      this.totalBytes += entry.bytes - (this.entries.get(id)?.bytes ?? 0);
      this.entries.set(id, entry);
    }
    this.checkBudget();
    for (const [id, entry, changed] of prepared) {
      this.notifyMembership(id);
      const path = entry.paths.get(name)!;
      this.notify(id, path, changed, origin, name, getAtPath(this.valueForWrite(entry), path));
    }
    return true;
  }

  find(path: string | MUDataPath, equals?: MUDataValue | null, limit = 100, generation?: number): MUDataFindResult {
    if (equals !== undefined && equals !== null && typeof equals !== 'string' && typeof equals !== 'number' && typeof equals !== 'boolean') {
      throw new TypeError('MU data find supports scalar equality only.');
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new RangeError('MU data find limit must be between 1 and 1000.');
    const matches: MUDataFindResult['matches'] = [];
    let total = 0;
    for (const [muId, entry] of this.entries) {
      if (generation !== undefined && this.identity(muId).generation !== generation) continue;
      const segments = this.path(entry, path);
      if (!segments) continue;
      const value = getAtPath(this.materialize(entry), segments);
      if (value === undefined || (equals !== undefined && value !== equals)) continue;
      total++;
      if (matches.length < limit) matches.push({ muId, ...(this.liveVisitor ? this.identity(muId) : {}), value: copyJson(value) });
    }
    return { matches, total, truncated: total > matches.length };
  }

  snapshot(): MUDataSnapshot {
    const result: MUDataDocumentSnapshot[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.document.kind === 'value') {
        const encoded = this.encodeDocument(entry, entry.document.value);
        if (!encoded.ok) throw new Error(encoded.reason);
        this.snapshotSerializations++;
        entry.document = { kind: 'text', canonical: encoded.text };
      }
      entry.dirty = false;
      result.push({ id, ...(this.liveVisitor ? { ...this.identity(id), template: this.templates.get(id) ?? null } : {}), canonical: entry.document.canonical, fields: entry.fields, authoredFields: entry.authoredFields,
        ...(entry.labelPaths.length ? { labelPaths: entry.labelPaths } : {}),
      });
    }
    return result;
  }

  /** Snapshot texts are trusted store output; external DES validation belongs to its participant. */
  restore(snapshot: MUDataSnapshot): void {
    const next = new Map<number, MUDataEntry>();
    const changes: number[] = [];
    let bytes = 0;
    for (const doc of snapshot) {
      const entry = this.makeEntry(doc.fields, { kind: 'text', canonical: doc.canonical }, utf8Bytes(doc.canonical));
      entry.authoredFields = doc.authoredFields ?? entry.fields;
      entry.labelPaths = doc.labelPaths?.length ? Object.freeze(doc.labelPaths.map(path => Object.freeze([...path]))) : NO_LABEL_PATHS;
      const before = this.entries.get(doc.id);
      const previousText = !before ? undefined : before.document.kind === 'text'
        ? before.document.canonical : this.encodeDocument(before, before.document.value);
      if ((typeof previousText === 'string' ? previousText : previousText?.ok ? previousText.text : undefined) !== doc.canonical) {
        changes.push(doc.id);
      }
      next.set(doc.id, entry);
      bytes += entry.bytes;
    }
    for (const [id, entry] of this.entries) {
      this.clearReported(entry.problems);
      if (!next.has(id)) changes.push(id);
    }
    for (const cache of this.missingProblems.values()) this.clearReported(cache);
    this.missingProblems.clear();
    this.entries.clear();
    for (const [id, entry] of next) this.entries.set(id, entry);
    this.totalBytes = bytes;
    this.checkBudget();
    for (const id of changes) this.notifyMembership(id);
    for (const id of changes) this.notify(id, ROOT_PATH, true, 'restore');
  }

  /** Explicit test insight, with no access to mutable documents or private storage. */
  inspectForTests(id: number): { representation: 'text' | 'value'; hasText: boolean; hasValue: boolean; dirty: boolean; bytes: number } | undefined {
    const entry = this.entries.get(id);
    return entry && {
      representation: entry.document.kind, hasText: Object.hasOwn(entry.document, 'canonical'),
      hasValue: Object.hasOwn(entry.document, 'value'), dirty: entry.dirty, bytes: entry.bytes,
    };
  }

  countersForTests(): { parses: number; snapshotSerializations: number; totalBytes: number; fullCanonicalizations: number } {
    return { parses: this.parses, snapshotSerializations: this.snapshotSerializations, totalBytes: this.totalBytes, fullCanonicalizations: this.fullCanonicalizations };
  }

  private encodeDocument(entry: MUDataEntry, value: MUDataJson): MUDataCanonicalTextResult {
    this.fullCanonicalizations++;
    return encodeMuDataDocument(entry.fields, value);
  }

  private checkBudget(): void {
    if (this.totalBytes > MU_DATA_TOTAL_MAX_BYTES) {
      if (this.budgetReported) return;
      this.budgetReported = true;
      reportProblem({ id: this.budgetProblem, code: 'mu-data-limit', severity: 'warning', title: 'MU data total budget exceeded', detail: 'Canonical MU documents exceed the 12 MiB aggregate budget. Writes remain enabled.' });
    } else if (this.budgetReported) {
      this.budgetReported = false;
      clearProblem(this.budgetProblem);
    }
  }

  private clearReported(cache: ProblemCache): void {
    for (let i = 0; i < cache.ids.length; i++) clearProblem(cache.ids[i]);
  }

  /** Cold on the first failure only; a repeated bad tick allocates nothing. */
  private report(id: number, field: string, code: string, writer: string, detail?: string): void {
    const entry = this.entries.get(id);
    let cache = entry?.problems ?? this.missingProblems.get(id);
    if (!cache) { cache = { flags: new Map(), ids: [] }; this.missingProblems.set(id, cache); }
    if (code === 'mu-data-limit') {
      const cause = `${code}:${detail}`;
      cache.causes ??= new Set();
      if (cache.causes.has(cause)) return;
      cache.causes.add(cause);
    }
    const bit = code === MU_DATA_UNKNOWN_FIELD ? 1 : code === MU_DATA_TYPE_MISMATCH ? 2 : code === 'mu-data-limit' ? 0 : code === MU_DATA_DOCUMENT_PROBLEM_CODES.reentrant ? 8 : 4;
    const flags = cache.flags.get(field) ?? 0;
    if ((flags & bit) !== 0) return;
    cache.flags.set(field, flags | bit);
    const problemId = `${code}:${id}:${field}${code === 'mu-data-limit' ? `:${cache.causes!.size}` : ''}`;
    cache.ids.push(problemId);
    const expected = entry?.index.get(field)?.Type ?? 'a declared field';
    const message = detail ?? `Writer "${writer}" could not write field "${field}" on engine MU ${id}: expected ${expected} (${code}).`;
    if (!entry) (cache.reports ??= []).push({ field, code, writer, detail: message });
    reportProblem({
      id: problemId, code, severity: 'warning', title: `MU data: ${field}`,
      detail: message,
    });
  }
}

export function encodeMuDataDocument(fields: readonly Readonly<MUDataField>[], value: MUDataJson): MUDataCanonicalTextResult {
  // Legacy names remain own scalar keys, never traversal segments.
  const legacy = fields.filter(f => isForbiddenMuDataKey(f.Name));
  if (legacy.length === 0 || value === null || typeof value !== 'object' || Array.isArray(value)) return canonicalMuDataText(value);
  const safe = { ...value };
  for (const field of legacy) delete safe[field.Name];
  const encoded = canonicalMuDataText(safe);
  if (!encoded.ok) return encoded;
  const parts: string[] = [];
  for (const key of Object.keys(value).sort()) {
    const scalar = canonicalMuDataText(value[key]);
    if (!scalar.ok) return scalar;
    parts.push(`${JSON.stringify(key)}:${scalar.text}`);
  }
  const text = `{${parts.join(',')}}`;
  const bytes = utf8Bytes(text);
  return bytes <= MU_DATA_MAX_BYTES ? { ok: true, text, bytes }
    : { ok: false, code: 'mu-data-limit', reason: 'Maximum canonical JSON size is 4096 UTF-8 bytes.' };
}
