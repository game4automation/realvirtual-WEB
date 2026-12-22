// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { PluginContext } from '../core/rv-plugin-context';
import type { SimRunPreparation } from '../core/sim-run-preparation';
import type { MuIdentity, MuSpawn } from '../core/sim-mu-lifecycle';
import type { SnapshotJson, SnapshotProviderFrame, Snapshottable } from '../core/sdk/rv-snapshot-contract-types';
import { fromSnapshotData } from '../core/engine/rv-snapshot-contract';
import {
  encodeMuDataDocument, type MUDataDocumentSnapshot, type MUDataDeclarationSnapshot,
  type MUDataPreparedState, type MUDataDocumentStore, type MUDataProblemSnapshot,
} from '../core/engine/rv-mu-data-doc-store';
import { canonicalMuDataText, type MUDataDocumentConfig, type MUDataJson } from '../core/engine/rv-mu-data-doc-types';
import { validateMUDataFields, isMUDataValue, type MUDataField } from '../core/engine/rv-mu-data-types';
import { MUDataDESStations, hasStationSnapshot, stationSnapshotSchema,
  type MUDataStationSnapshot, type PreparedStations, type StationRuntimes } from './mu-data-des-stations';

const OWNER = 'mu.data';
type Ref = MuIdentity & { muRef: { id: number; gen: number } };
interface Document extends Ref {
  canonical: string;
  template: string | null;
  fields: MUDataField[];
}
interface State extends Partial<MUDataStationSnapshot> {
  docs: Document[];
  declared: MUDataDeclarationSnapshot[];
  order: Ref[];
  bare: Array<Ref & { template?: string; problems?: readonly MUDataProblemSnapshot[] }>;
}
interface Prepared { store: MUDataPreparedState; members: Map<number, MuIdentity>; stations?: PreparedStations }

const ref = ({ id, generation }: MuIdentity): Ref => ({ id, generation, muRef: { id, gen: generation } });
const key = ({ id, generation }: MuIdentity) => `${id}:${generation}`;
function fail(message: string): never { throw new Error(`mu-data-snapshot: ${message}`); }

/** No runner references: logical membership comes exclusively from the run's notifications. */
export class MUDataDES {
  private members = new Map<number, MuIdentity>();
  private releaseRun: (() => void) | null = null;
  private stations: MUDataDESStations | null = null;

  get stationsPrepared(): boolean { return this.stations !== null; }

  constructor(private readonly ctx: PluginContext, private readonly store: MUDataDocumentStore,
    private readonly resolveTemplate: (node: Object3D) => MUDataDocumentConfig | null,
    private readonly stationRuntimes: () => StationRuntimes | null = () => null) {}

  private config(node: Object3D): MUDataDocumentConfig | null {
    return this.resolveTemplate(node);
  }

  prepare(run: SimRunPreparation): void {
    this.releaseRun?.();
    // Documents of the continuous mode never belong to a DES run: the run starts with an empty store.
    this.store.clear();
    const events = run.events;
    if (!events.onMuSpawned || !events.onMuRetired || !events.registerSnapshotGate) {
      throw new Error('MU data requires DES lifecycle listeners and snapshot gates');
    }
    let released = false;
    const offVisitor = this.store.useLiveVisitor(visit => { for (const id of this.members.keys()) visit(id); });
    this.releaseRun = () => {
      if (released) return;
      released = true;
      try { this.stations?.dispose(); }
      finally {
        this.stations = null; offVisitor(); this.members.clear(); this.store.clear();
      }
    };
    run.own(this.releaseRun);
    events.onMuSpawned(OWNER, event => this.spawn(event));
    events.onMuRetired(OWNER, identity => {
      const stations = this.stations, members = this.members;
      let issue: string | null = null;
      try {
        if (stations?.references(identity)) {
          let text: string | null = null;
          try {
            const doc = this.store.get(identity.id, [], identity.generation);
            const encoded = doc === undefined ? null : encodeMuDataDocument(this.store.fields(identity.id, identity.generation), doc);
            if (encoded?.ok) text = encoded.text;
            else if (encoded) issue = encoded.reason;
          } catch (error) { issue = error instanceof Error ? error.message : 'The retirement document could not be encoded.'; }
          stations.retire(identity, text);
        }
      } finally {
        try { this.store.retire(identity); }
        finally { if (members.get(identity.id)?.generation === identity.generation) members.delete(identity.id); }
      }
      if (issue && this.stations === stations) {
        stations?.reportRetirementProblem(identity, issue);
      }
    });
    events.registerSnapshotProvider(OWNER, ({ raw }) => [this.participant(raw)]);
    events.registerSnapshotGate(OWNER, {
      check: () => this.store.deliveringChanges
        ? { code: 'mu-data-store-delivering', detail: 'MU data is delivering synchronous change callbacks.' }
        : this.stations?.evaluating
          ? { code: 'mu-data-stations-evaluating', detail: 'MU data stations are evaluating synchronous work or holding a pulse batch.' } : null,
      // Delivery ends within this synchronous stack, before promise continuations run.
      whenClear: () => Promise.resolve(),
    });
    const runtimes = this.stationRuntimes();
    if (runtimes) {
      const stations = new MUDataDESStations(this.ctx, events, runtimes,
        target => this.members.has(target.id) && this.members.get(target.id)!.generation === target.generation);
      stations.prepare(run);
      this.stations = stations;
    }
    run.resetState(() => { this.members.clear(); this.store.clear(); });
  }

  dispose(): void { this.releaseRun?.(); this.releaseRun = null; }

  private spawn(event: MuSpawn): void {
    const { id, generation, templateNode, templateExtras } = event;
    const config = templateNode ? this.config(templateNode)
      : templateExtras?.MUData as MUDataDocumentConfig | undefined;
    const template = config && templateNode ? this.ctx.nodes?.getAddressForNode(templateNode) ?? null : null;
    if (config && !template) throw new Error('MU data template requires a stored node address');
    const identity = { id, generation };
    this.members.set(id, identity); this.store.track(identity, template);
    if (config) this.store.initialize(id, config);
    else this.store.initializeRuntime(id);
  }

  private capture(): State {
    const snapshots = this.store.snapshot();
    const byId = new Map(snapshots.map(doc => [doc.id, doc]));
    const docs: Document[] = [], bare: State['bare'] = [];
    for (const identity of this.members.values()) if (!byId.has(identity.id)) {
      const problems = this.store.bareProblems(identity.id);
      const template = this.store.templateFor(identity.id);
      bare.push({ ...ref(identity), ...(template ? { template } : {}), ...(problems.length ? { problems } : {}) });
    }
    for (const doc of snapshots) {
      const identity = this.members.get(doc.id);
      if (!identity) fail('document without logical membership');
      const config = doc.template ? this.template(doc.template) : null;
      const authored = config?.Fields ?? [];
      docs.push({ ...ref(identity), canonical: doc.canonical, template: doc.template ?? null,
        fields: doc.fields.filter(field => !authored.some(a => sameField(a, field))).map(field => ({
          Name: field.Name, Type: field.Type, Default: field.Default ?? null, ShowOnLabel: field.ShowOnLabel,
        })) });
    }
    return { docs, declared: this.store.declarationSnapshot(), order: snapshots.map(doc => ref(this.store.identity(doc.id))), bare,
      ...this.stations?.captureSnapshot() };
  }

  private template(address: string): MUDataDocumentConfig {
    const node = this.ctx.resolveReference(address);
    const config = node && this.config(node);
    if (!config) fail(`missing template '${address}'`);
    return config;
  }

  private participant(raw?: SnapshotProviderFrame): Snapshottable {
    if (raw) this.stations?.assertReadInventory(raw);
    let prepared: Prepared | undefined;
    let validated: SnapshotJson | undefined;
    const prepare = (json: SnapshotJson): Prepared => {
      if (json !== validated || !prepared) {
        prepared = this.validate(fromSnapshotData(json, { participant: OWNER, ...stationSnapshotSchema }) as SnapshotJson, raw);
        validated = json;
      }
      return prepared;
    };
    return {
      key: OWNER, version: 1, dependencies: ['des.mus', 'des.rng', 'des.signals', ...(this.stations ? ['core.settle'] : [])],
      schema: stationSnapshotSchema,
      capture: () => this.capture(),
      validate: json => {
        try { prepare(json); return []; }
        catch (error) { return [String(error)]; }
      },
      prepare,
      commit: value => {
        const next = value as Prepared;
        this.store.replaceState(next.store); this.members = next.members;
        this.stations?.restoreSnapshot(next.stations);
      },
    };
  }

  private validate(json: SnapshotJson, raw?: SnapshotProviderFrame): Prepared {
    const state = json as unknown as State;
    if (!state || !Array.isArray(state.docs) || !Array.isArray(state.declared)
      || !Array.isArray(state.order) || !Array.isArray(state.bare)) fail('invalid document inventory');
    const allowed = ['docs', 'declared', 'order', 'bare', 'stations', 'pending', 'seq', 'batchesConsumed', 'reads', 'slots', 'settleOverflowed'];
    if (Object.keys(state).some(key => key === '__proto__' || !allowed.includes(key))) fail('station snapshot root: key set mismatch');
    const mus = raw?.parts.find(part => part.key === 'des.mus')?.state as { records?: unknown[] } | undefined;
    const live = new Map<number, MuIdentity>();
    if (raw && !Array.isArray(mus?.records)) fail('missing incoming des.mus');
    for (const value of raw ? mus!.records! : this.members.values()) {
      const record = value as MuIdentity & { retired?: boolean };
      if (!record.retired) live.set(record.id, { id: record.id, generation: record.generation });
    }
    const stationState = hasStationSnapshot(state);
    if (!this.stations && stationState) fail('station state without stations');
    const stations = this.stations?.prepareSnapshot(state, raw, live);
    const members = new Map<number, MuIdentity>();
    const check = (value: Ref, membership: boolean): void => {
      if (!value || !Number.isSafeInteger(value.id) || value.id < 0 || !Number.isSafeInteger(value.generation)
        || value.generation < 0 || value.muRef?.id !== value.id || value.muRef?.gen !== value.generation) fail('invalid MU identity');
      if (live.get(value.id)?.generation !== value.generation) fail(`MU ${key(value)} is not alive in incoming des.mus`);
      if (membership) {
        if (members.has(value.id)) fail(`duplicate MU ${key(value)}`);
        members.set(value.id, { id: value.id, generation: value.generation });
      }
    };
    const declared = new Map<string, MUDataDeclarationSnapshot>();
    for (const d of state.declared) {
      if (!d || typeof d.name !== 'string' || declared.has(d.name) || !Array.isArray(d.owners) || !d.owners.length
        || d.owners.some(owner => typeof owner !== 'string' || !owner) || new Set(d.owners).size !== d.owners.length
        || validateMUDataFields([{ Name: d.name, Type: d.type, Default: d.default, ShowOnLabel: false }])
        || !canonicalMuDataText(d.default).ok || ['__proto__', 'constructor', 'prototype'].includes(d.name)) fail('invalid runtime declaration');
      declared.set(d.name, d);
    }
    if (validateMUDataFields(state.declared.map(d => ({ Name: d.name, Type: d.type, Default: d.default, ShowOnLabel: false })))) fail('invalid declaration inventory');
    const docs = new Map<string, MUDataDocumentSnapshot>();
    const values = new Map<number, MUDataJson>();
    for (const doc of state.docs) {
      check(doc, true);
      if (doc.template !== null && typeof doc.template !== 'string' || typeof doc.canonical !== 'string'
        || !Array.isArray(doc.fields) || validateMUDataFields(doc.fields)) fail('invalid document');
      const config = doc.template === null ? { Fields: [] } : this.template(doc.template);
      if (validateMUDataFields(config.Fields)) fail('invalid template fields');
      const fields: MUDataField[] = config.Fields.map(field => ({ ...field }));
      for (const field of doc.fields) {
        if (fields.some(f => f.Name === field.Name)) fail('duplicate or conflicting template field');
        const d = declared.get(field.Name);
        if (!d || d.type !== field.Type || d.default !== (field.Default ?? null) || field.ShowOnLabel !== false) fail('undeclared runtime field');
        fields.push(field);
      }
      for (const d of declared.values()) {
        const field = fields.find(f => f.Name === d.name);
        if (!field || field.Type !== d.type) fail('missing or conflicting declared field');
      }
      if (validateMUDataFields(fields)) fail('invalid effective fields');
      let value: MUDataJson;
      try { value = JSON.parse(doc.canonical); } catch { fail('invalid JSON'); }
      const encoded = encodeMuDataDocument(fields, value!);
      if (!encoded.ok || encoded.text !== doc.canonical) fail('noncanonical or oversized document');
      if (fields.length) {
        if (!value! || typeof value! !== 'object' || Array.isArray(value!)) fail('legacy fields require an object');
        for (const field of fields) if (Object.hasOwn(value!, field.Name)
          && !isMUDataValue(field.Type, (value! as Record<string, MUDataJson>)[field.Name])) fail('legacy field type conflict');
      }
      values.set(doc.id, value!);
      docs.set(key(doc), { id: doc.id, generation: doc.generation, template: doc.template, canonical: doc.canonical,
        fields, authoredFields: config.Fields });
    }
    const problems = new Map<number, readonly MUDataProblemSnapshot[]>();
    for (const bare of state.bare) {
      check(bare, true);
      if (bare.template !== undefined) {
        if (typeof bare.template !== 'string') fail('invalid bare MU template');
        this.template(bare.template);
      }
      if (bare.problems !== undefined) {
        if (!Array.isArray(bare.problems) || bare.problems.some(p => !p || typeof p.field !== 'string'
          || typeof p.code !== 'string' || !p.code.startsWith('mu-data-')
          || typeof p.writer !== 'string' || typeof p.detail !== 'string')) fail('invalid bare MU problems');
        problems.set(bare.id, bare.problems.map(p => ({ ...p })));
      }
    }
    if (members.size !== live.size) fail('living MU missing from docs and bare');
    if (state.order.length !== docs.size) fail('invalid document order');
    const ordered: MUDataDocumentSnapshot[] = [];
    for (const identity of state.order) {
      check(identity, false);
      const doc = docs.get(key(identity));
      if (!doc) fail('missing or duplicate document in order');
      ordered.push(doc); docs.delete(key(identity));
    }
    const store = this.store.prepareState(ordered, state.declared, [...members.values()], values, problems);
    for (const bare of state.bare) if (bare.template !== undefined) store.templates.set(bare.id, bare.template);
    return { store, members, stations };
  }
}

function sameField(a: Readonly<MUDataField>, b: Readonly<MUDataField>): boolean {
  return a.Name === b.Name && a.Type === b.Type && (a.Default ?? null) === (b.Default ?? null)
    && a.ShowOnLabel === b.ShowOnLabel;
}
