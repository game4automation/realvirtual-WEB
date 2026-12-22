// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { owns, returnRefusals, type DocumentOpenContext } from '../../engine/rv-document-open';
import { debug } from '../../engine/rv-debug';
import { LoadAbortedError } from '../../engine/rv-scene-loader';
import { getProjectStore } from '../../project/project-store';
import { reportOpenFailure } from '../open-failure-report';
import { openProjectsDashboard, setProjectsView } from '../projects/projects-dashboard-store';
import type { SceneStore } from './scene-store';
import { getSceneStore } from './scene-store-singleton';
import { isEditorSceneOpen } from './scene-store-open-owner';

const cleaned = new Set<number>();
const preflightRefusals = new WeakMap<object, number>();

/** Failures before a store load (mode lookup, routing, readiness) use the same D7 state. */
export async function failCurrentDocumentOpen(context: DocumentOpenContext, name: string, reason: unknown): Promise<void> {
  const store = getSceneStore();
  if (store && '_viewer' in store) await failSceneOpen(store, context, name, reason, false);
  else reportOpenFailure(context, { kind: 'document', name, reason });
}

/** D7 cleanup is only for the current ordinary open; D10 restores before reporting. */
export async function failSceneOpen(store: SceneStore, context: DocumentOpenContext, name: string, reason: unknown, transient: boolean, preflightRefused = false): Promise<void> {
  const refusal = reason !== null && typeof reason === 'object' ? reason : undefined;
  if (preflightRefused && refusal) preflightRefusals.set(refusal, context.openId);
  // startLayoutEditorExplicit is a WebStartLayout hint (default true), not editor-handoff ownership.
  // The handoff marks its inherited context explicitly before entering SceneStore.
  if (context.failureReport !== undefined || isEditorSceneOpen(context) || store['_viewer'].modes?.activeMode === 'editor') return;
  if (reason instanceof LoadAbortedError) return;
  if (reason instanceof Error && returnRefusals.get(reason) === context.openId) return;
  if (!owns(context)) { reportOpenFailure(context, { kind: 'document', name, reason }); return; }
  if (preflightRefused || (refusal && preflightRefusals.get(refusal) === context.openId)) {
    reportOpenFailure(context, { kind: 'document', name, reason });
    return;
  }
  if (reason instanceof Error && reason.name === 'ProjectOpenFailedError') {
    reportOpenFailure(context, { kind: 'project', name, reason });
    return;
  }
  if (transient) cleaned.add(context.openId);
  if (!transient && !cleaned.has(context.openId)) {
    cleaned.add(context.openId);
    try { await store.unloadForProjectSwitch(context); }
    catch (cleanup) { debug('loader', 'Open failure cleanup failed', cleanup); }
    if (!owns(context)) return;
    store['_loading'] = store['_busy'] = false;
    store['_notify']();
    const project = getProjectStore().getProject();
    // D7: the current project's dashboard; without a project the project list.
    openProjectsDashboard();
    setProjectsView(project ? 'project' : 'projects');
  }
  reportOpenFailure(context, { kind: 'document', name, reason });
}
