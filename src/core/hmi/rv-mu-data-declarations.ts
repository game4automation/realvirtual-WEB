// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useSyncExternalStore } from 'react';
import type { Object3D } from 'three';
import type { FieldRendererProps } from './rv-field-renderer-registry';
import { getActiveAssetContext, subscribeActiveAsset } from '../editor/active-asset-store';
import type { RvAssetOp } from '../ops/rv-unified-ops';
import { collectMUDataDeclarations, type MUDataDeclarations } from './rv-mu-data-station-target';

type DeclarationViewer = NonNullable<FieldRendererProps['viewer']>;
type Declarations = MUDataDeclarations;
interface DeclarationIndex {
  read: () => Declarations;
  subscribe: (refresh: () => void) => () => void;
}
const EMPTY_DECLARATIONS: Declarations = { templates: [], candidates: [] };
const declarationIndices = new WeakMap<DeclarationViewer, DeclarationIndex>();
export const isMUData = (type: string) => /^MUData(?:_\d+)?$/.test(type);

/** Structured field edits and undo/redo need the document's post-apply hook too. */
function changesDeclarations(op: RvAssetOp): boolean {
  if (op.kind === 'composite') return op.ops.some(child => changesDeclarations(child as RvAssetOp));
  if ('componentType' in op) return isMUData(op.componentType);
  // These ops introduce or detach whole subtrees (including their MUData blocks).
  return op.kind === 'importCad' || op.kind === 'cloneNode' || op.kind === 'createNode'
    || op.kind === 'deleteNode' || op.kind === 'mergeMesh' || op.kind === 'separateMesh';
}

/** One lazy snapshot per viewer/document, shared by editors and every slot query. */
export function declarationsFor(viewer: DeclarationViewer): DeclarationIndex {
  let index = declarationIndices.get(viewer);
  if (index) return index;
  let snapshot: Declarations | null = null;
  let root: Object3D | null | undefined;
  let openId: number | undefined;
  const document = () => {
    const active = getActiveAssetContext();
    return active?.viewer === viewer ? active.doc : null;
  };
  let doc = document();
  let snapshotDocument = doc;
  const listeners = new Set<() => void>();
  let offs: ((() => void) | undefined)[] = [];
  let offDocument: (() => void) | undefined;
  let waitingForScene = false;
  let readyEpoch = 0;
  const invalidate = () => {
    snapshot = null;
    for (const refresh of listeners) refresh();
  };
  const awaitScene = () => {
    if (!viewer.whenSceneReady) { invalidate(); return; }
    const epoch = ++readyEpoch;
    waitingForScene = true;
    // model-loaded is not a complete scene (plugins 3). UI reads stay empty until the join.
    invalidate();
    void viewer.whenSceneReady().then(() => {
      if (epoch !== readyEpoch) return;
      waitingForScene = false;
      invalidate();
    });
  };
  const attachDocument = () => {
    offDocument?.();
    doc = document();
    offDocument = doc?.executor?.addApplyListener(op => { if (changesDeclarations(op)) invalidate(); });
  };
  index = {
    read: () => {
      if (waitingForScene) return EMPTY_DECLARATIONS;
      if (viewer.sceneLoadGate?.loading || viewer.placements?.state === 'materializing') {
        awaitScene();
        return EMPTY_DECLARATIONS;
      }
      const currentDoc = document();
      if (!snapshot || root !== viewer.currentModelRoot || openId !== viewer.documentOpenId || snapshotDocument !== currentDoc) {
        root = viewer.currentModelRoot;
        openId = viewer.documentOpenId;
        snapshotDocument = currentDoc;
        // Event handlers only invalidate; traversal happens once on the next UI read.
        snapshot = collectMUDataDeclarations(root);
      }
      return snapshot;
    },
    subscribe: refresh => {
      listeners.add(refresh);
      if (listeners.size === 1) {
        attachDocument();
        offs = ['layout-content-added', 'layout-content-removed']
          .map(event => viewer.on?.(event, invalidate));
        offs.push(viewer.on?.('model-loaded', awaitScene));
        offs.push(viewer.on?.('model-cleared', () => {
          readyEpoch++; waitingForScene = false;
          root = null; snapshotDocument = null;
          invalidate();
        }));
        offs.push(viewer.on?.('component-field-changed', event => {
          if (!event || isMUData(event.componentType)) invalidate();
        }));
        offs.push(subscribeActiveAsset(() => {
          if (doc === document()) return;
          attachDocument();
          invalidate();
        }));
      }
      return () => {
        listeners.delete(refresh);
        if (listeners.size) return;
        for (const off of offs) off?.();
        offs = [];
        readyEpoch++; waitingForScene = false;
        offDocument?.(); offDocument = undefined;
        // No listeners means changes can go unnoticed; never reuse that snapshot on remount.
        snapshot = null; root = null; doc = null; snapshotDocument = null;
      };
    },
  };
  declarationIndices.set(viewer, index);
  return index;
}

/** Document edits and placements can change declarations without replacing the root. */
export function subscribeDeclarations(viewer: DeclarationViewer, refresh: () => void): () => void {
  return declarationsFor(viewer).subscribe(refresh);
}

const emptySubscribe = () => () => {};
const emptySnapshot = () => EMPTY_DECLARATIONS;
export function useDeclarations(viewer: FieldRendererProps['viewer']) {
  const index = viewer ? declarationsFor(viewer) : null;
  return useSyncExternalStore(index?.subscribe ?? emptySubscribe, index?.read ?? emptySnapshot);
}

