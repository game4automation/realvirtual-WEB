// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { documentOpenContext, type DocumentOpenContext } from '../../engine/rv-document-open';
import type { RVViewer } from '../../rv-viewer';
import type { SceneStore } from './scene-store';

const editorHandoffs = new WeakSet<DocumentOpenContext>();
export function markEditorSceneOpen(context: DocumentOpenContext): void { editorHandoffs.add(context); }
export function isEditorSceneOpen(context: DocumentOpenContext): boolean { return editorHandoffs.has(context); }

/** Only a failed load brings the reporting UI into this module graph. */
export async function reportSceneOpenFailure(store: SceneStore, context: DocumentOpenContext, name: string, error: unknown, transient = false, preflightRefused = false): Promise<void> {
  const { failSceneOpen } = await import('./scene-store-open-failure');
  await failSceneOpen(store, context, name, error, transient, preflightRefused);
}

/** A rollback baseline is committed state, never another opening's speculative shell. */
export class SceneStoreOpenOwner<T extends { workspace: object | null }> {
  private committed: T | undefined;
  private readonly speculative = new WeakSet<object>();
  candidate(workspace: object): void { this.speculative.add(workspace); }
  baseline(capture: () => T, loading: boolean): T {
    const value = capture();
    if (this.committed === undefined || (!loading && (!value.workspace || !this.speculative.has(value.workspace)))) this.committed = value;
    return this.committed;
  }
  commit(value: T): void {
    if (value.workspace) this.speculative.delete(value.workspace);
    this.committed = value;
  }
}

/** An allocated intent lets admission finish before viewer initialization without allocating again. */
export function beginSceneOpen(viewer: RVViewer, label: string, inherited?: DocumentOpenContext, allocated?: DocumentOpenContext): DocumentOpenContext {
  const context = documentOpenContext(label, allocated ?? inherited);
  if (!inherited) viewer.beginDocumentOpen?.(true);
  return context;
}

export function captureWorkspace(this: SceneStore): ReturnType<SceneStore['_captureWorkspace']> {
  return {
    workspace: this['_workspace'],
    documentOpenIntent: this['_documentOpenState'].intent,
    settings: { ...this['_settings'] },
    rootComponentBase: this['_rootComponentBase'],
    baseComponentKeys: this['_baseComponentKeys'],
    baselineOps: this['_ops'].slice(0, this['_doc'].baselineFloor),
    ops: [...this['_ops']],
    redoStack: this['_doc'].captureHistory().redoOps,
    saved: this['_saved'],
  };
}

export function restoreWorkspace(this: SceneStore, state: Parameters<SceneStore['_restoreWorkspace']>[0]): void {
  this['_workspace'] = state.workspace;
  this['_documentOpenState'].intent = state.documentOpenIntent;
  this['_settings'] = state.settings;
  this['_rootComponentBase'] = state.rootComponentBase;
  this['_baseComponentKeys'] = state.baseComponentKeys;
  this['_doc'].restoreHistory({
    ops: [...state.ops],
    redoOps: [...state.redoStack],
    baselineIds: state.baselineOps.map((o) => o.id),
    baselineFloor: state.baselineOps.length,
    metaDirty: false,
  });
  this['_saved'] = state.saved;
  this['_notify']();
}
