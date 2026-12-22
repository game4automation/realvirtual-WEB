// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { PluginContextImpl } from '../rv-plugin-context';
import { getMUDataDocumentAccess as getMUDataAccess, readMUData, writeMUData, hasMUData, deleteMUData, findMUData, subscribeMUDataChanges, declareMUDataField, releaseMUDataDeclarations } from '../engine/rv-mu-data-doc-access';
import type { MUDataDocumentChangeListener, MUDataFindResult } from '../engine/rv-mu-data-doc-store';
import type { MUDataJson, MUDataPath } from '../engine/rv-mu-data-doc-types';
import type { MUDataType, MUDataValue } from '../engine/rv-mu-data-types';
import type { RVViewer } from '../rv-viewer';

export interface MUDataCapabilities {
  /** Null until ensureFeature('mu-data'); subscriptions belong to this plugin and model. */
  readonly muData: MUDataFacade | null;
}

export interface MUDataFacade {
  /** True while MU data DOCUMENTS are usable, in continuous and in DES runs. Not "stations active". */
  readonly active: boolean;
  get(muId: number, path: string, generation?: number): MUDataJson | undefined;
  set(muId: number, path: string, value: MUDataJson, generation?: number): void;
  has(muId: number, path: string, generation?: number): boolean;
  delete(muId: number, path: string, generation?: number): boolean;
  find(path: string, equals?: MUDataValue | null, generation?: number): MUDataFindResult;
  onChange(callback: MUDataDocumentChangeListener): () => void;
  declareField(name: string, type: MUDataType, defaultValue: MUDataValue | null | undefined): boolean;
  releaseDeclarations(): void;
}

const facades = new WeakMap<object, MUDataFacade>();
const subscriptions = new WeakMap<object, Set<() => void>>();
/** '' addresses the whole document; reading it for an MU without a document gives undefined. */
const ROOT_PATH: MUDataPath = Object.freeze([]);

/** Feature teardown also covers direct disposal, which need not emit a viewer event. */
export function releaseMUDataFacades(events: object): void {
  for (const off of subscriptions.get(events) ?? []) off();
}

function createFacade(viewer: RVViewer, pluginId: string): MUDataFacade {
  const access = () => getMUDataAccess(viewer);
  const origin = `plugin:${pluginId}`;
  const own = (release: () => void): (() => void) => {
    const owned = subscriptions.get(viewer) ?? new Set<() => void>();
    subscriptions.set(viewer, owned);
    let live = true;
    const off = () => {
      if (!live) return;
      live = false;
      release(); offModel(); offPlugin(); owned.delete(off);
      if (owned.size === 0) subscriptions.delete(viewer);
    };
    const offModel = viewer.on('model-cleared', off);
    const offPlugin = viewer.on('plugins-changed', ({ id, kind }) => {
      if ((id === pluginId || id === 'mu-data-runtime') && ['disabled', 'user-disabled', 'removed'].includes(kind)) off();
    });
    owned.add(off);
    return off;
  };
  let releaseOwned: (() => void) | undefined;
  return {
    get active() { const h = access(); return !!h && (h.documentsActive ?? h.active); },
    get: (muId, path, generation) => readMUData(access(), muId, path === '' ? ROOT_PATH : path, generation),
    set: (muId, path, value, generation) => writeMUData(access(), muId, path, value, origin, generation),
    has: (muId, path, generation) => hasMUData(access(), muId, path, generation),
    delete: (muId, path, generation) => deleteMUData(access(), muId, path, origin, generation),
    find: (path, equals, generation) => findMUData(access(), path, equals, 100, generation),
    declareField(name, type, defaultValue) {
      const accepted = declareMUDataField(access(), name, type, defaultValue, origin);
      if (accepted && !releaseOwned) releaseOwned = own(() => {
        releaseOwned = undefined;
        releaseMUDataDeclarations(access(), origin);
      });
      return accepted;
    },
    releaseDeclarations() {
      if (releaseOwned) releaseOwned();
      else releaseMUDataDeclarations(access(), origin);
    },
    onChange(callback) {
      return own(subscribeMUDataChanges(access(), callback));
    },
  };
}

/** Loaded with the feature, like stage-record capabilities; no facade body in startup. */
export function installMUDataFacade(): void {
  Object.defineProperty(PluginContextImpl.prototype, 'muData', {
    configurable: true,
    get(this: object): MUDataFacade | null {
      // These are the context's private bindings, as in stage-record-facades.
      const { _viewer: viewer, _writerId: pluginId } = this as { _viewer: RVViewer; _writerId: string };
      if (!getMUDataAccess(viewer)) return null;
      let facade = facades.get(this);
      if (!facade) { facade = createFacade(viewer, pluginId); facades.set(this, facade); }
      return facade;
    },
  });
}
