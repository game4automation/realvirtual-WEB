// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { RVStorageLocations } from '../core/storage-locations/rv-storage-locations';
import { StorageTransfer } from '../core/storage-locations/transfer/StorageTransfer';
import { toBehavior } from '../core/material-flow/define-material-flow';
import { generatedSignalRemoval } from '../core/behavior-generated-signals';
import { refreshContinuousTransfer, retryContinuousTransferGroup } from '../core/storage-locations/transfer/storage-transfer-continuous';
import { onTransferGroupReleased } from '../core/storage-locations/transfer/storage-transfer-booking';
import { storageSnapshotParticipant } from '../core/storage-locations/rv-storage-snapshot';
import { fieldReferenceContext } from '../core/engine/rv-reference-context';
import { getSchemaDefaults } from '../core/engine/rv-component-registry';
import { clearProblem, reportProblem } from '../core/hmi/problems-store';
import { STORAGE_TRANSFER_PROBLEM_CODES } from '../core/storage-locations/transfer/storage-transfer-booking';
import type { Object3D } from 'three';
import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import type { Snapshottable } from '../core/sdk/rv-snapshot-contract-types';

export function activate(viewer: RVViewer): void {
  if (!viewer.getPlugin('storage-locations')) viewer.use(new StorageLocationsPlugin(), 'core');
}

export class StorageLocationsPlugin implements RVViewerPlugin {
  readonly id = 'storage-locations';
  readonly core = true;
  private context?: PluginContext;
  private readonly transfers = new Set<Object3D>();
  private off?: () => void;
  private offBehavior?: () => void;
  private offTransferEvents?: () => void;
  private installGeneration = 0;
  init(_viewer: RVViewer, context?: PluginContext): void { this.context = context; this.install(); }
  onActivate(): void { this.install(); }
  private install(): void {
    const context = this.context;
    if (!context) return;
    // Plugins 1/4/9, tier-boundary 7: the lazy feature owns registration and
    // the host-owned disposer tears down every active payload binding.
    if (!this.offBehavior) {
      const behavior = toBehavior(StorageTransfer);
      this.offBehavior = context.registerBehavior?.('StorageTransfer', { ...behavior, bind: rv => {
        behavior.bind(rv);
        this.transfers.add(rv.root);
        rv.onDispose(() => this.transfers.delete(rv.root));
      } }, generatedSignalRemoval);
      if (this.offBehavior) {
        const generation = ++this.installGeneration;
        // Plugins 3: init only registers. Discover an existing model after its
        // scene-ready join, once for this installation (including reactivation).
        void context.whenSceneReady().then(() => {
          if (this.context !== context || generation !== this.installGeneration || !this.offBehavior) return;
          context.scene.eachNode(node => {
            if (node.userData.realvirtual?.StorageTransfer != null) context.bindPayloadType?.(node, 'StorageTransfer');
          });
        });
      }
    }
    if (!this.offTransferEvents && context.events) {
      const refresh = (reset: boolean): void => {
        for (const node of this.transfers) refreshContinuousTransfer(node, reset);
      };
      // One feature-owned observer can restore an undone component without
      // leaving per-component event subscriptions behind after its removal.
      const offMode = context.events.on('simulation-mode-changed', ({ mode }) => {
        // DES resets in run preparation, before binding and before snapshot restore.
        if (mode === 'continuous') this.resetStorages();
        refresh(true);
      });
      const offStructure = context.events.on('editor-structure-changed', ({ rebuiltRoots }) => {
        // Release before discovery so undo/removal frees the old claim and all
        // per-bind resources. Never scan unrelated scene nodes (plugins 4/9).
        for (const node of this.transfers) {
          if (node.userData.realvirtual?.StorageTransfer == null || (context.nodes && !context.nodes.getPathForNode(node))) {
            context.releasePayloadType?.(node, 'StorageTransfer');
          }
        }
        for (const root of rebuiltRoots ?? []) root.traverse(node => {
          if (node.userData.realvirtual?.StorageTransfer != null && context.nodes?.getPathForNode(node)) {
            context.bindPayloadType?.(node, 'StorageTransfer');
          }
        });
        refresh(false);
      });
      const pendingFields = new Set<Object3D>();
      const offField = context.events.on('component-field-changed', ({ nodePath, componentType }) => {
        if (componentType !== 'StorageTransfer') return;
        const node = context.nodes?.getNode(nodePath);
        if (!node || !this.transfers.has(node) || pendingFields.has(node)) return;
        pendingFields.add(node);
        // Finish the document write (including placed-reference context) first;
        // coalesce a multi-field edit and reset only its own live adapter.
        queueMicrotask(() => {
          if (pendingFields.delete(node) && this.transfers.has(node)) refreshContinuousTransfer(node, true);
        });
      });
      const offGroup = onTransferGroupReleased((model, group) => {
        for (const node of this.transfers) retryContinuousTransferGroup(node, model, group);
      });
      this.offTransferEvents = () => { offMode(); offStructure(); offField(); offGroup(); pendingFields.clear(); };
    }
    if (this.off) return;
    this.off = context.registerRunPreparation?.(this.id, {
      prepare: run => {
        // Run lifetime, including scene-loaded reset/rebind. Snapshot application
        // follows material startup and must win over this initial empty model.
        const canReplayInputs = typeof run.replayInputs === 'function';
        run.resetState(() => {
          this.resetStorages();
          // Minimal preparation hosts may expose only resetState and own.
          if (!canReplayInputs) run.own(this.reportUnservedFillGroups());
        });
        // T-3: diagnose even a storage with no transfer at all. This phase runs
        // after all storage resets, against the fully bound scene (plugins 3/4).
        if (canReplayInputs) run.replayInputs(() => run.own(this.reportUnservedFillGroups()));
        run.own(run.events.registerSnapshotProvider('storage.locations', () => {
          const participants: Snapshottable[] = [];
          const nodes = context.nodes;
          nodes?.forEachNode((_path, node) => {
            for (const instance of context.scene.getComponents(node)) {
              if (!(instance instanceof RVStorageLocations)) continue;
              const address = nodes.getAddressForNode(node);
              if (!address) throw new Error('StorageLocationsMissingAddress');
              participants.push(storageSnapshotParticipant(address, () => instance.model));
            }
          });
          return participants.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
        }));
      },
    });
  }
  private resetStorages(): void {
    const context = this.context;
    context?.nodes?.forEachNode((_path, node) => {
      for (const instance of context.scene.getComponents(node)) {
        if (instance instanceof RVStorageLocations) instance.reset();
      }
    });
  }
  private reportUnservedFillGroups(): () => void {
    const context = this.context, nodes = context?.nodes;
    const storages: RVStorageLocations[] = [], served = new Map<Object3D, Set<number>>(), ids: string[] = [];
    nodes?.forEachNode((_path, node) => {
      for (const instance of context!.scene.getComponents(node)) {
        if (instance instanceof RVStorageLocations) storages.push(instance);
      }
      for (const [type, props] of Object.entries(node.userData.realvirtual ?? {})) {
        if (!/^StorageTransfer(?:_\d+)?$/.test(type)) continue;
        const config = props as { Storage?: { address?: string }; Group?: number };
        if (typeof config.Storage?.address !== 'string') continue;
        // Node identity 1/4/5/9: resolve the authored address in its storing document.
        const result = nodes.resolveRef(node, config.Storage, { context: fieldReferenceContext(node, type, 'Storage') });
        if (result.status !== 'resolved') continue;
        let groups = served.get(result.node);
        if (!groups) served.set(result.node, groups = new Set());
        groups.add(config.Group ?? getSchemaDefaults('StorageTransfer').Group as number);
      }
    });
    for (const storage of storages) {
      if (!storage.InitialFill || storage.node.userData.realvirtual?.StorageLocations?.FillFromSource == null) continue;
      const groups = new Set(Array.from({ length: storage.placeCount }, (_, slot) => storage.groupOf(slot)!));
      for (const group of groups) {
        if (served.get(storage.node)?.has(group)) continue;
        const id = `storage-fill:${nodes!.getAddressForNode(storage.node) ?? storage.node.uuid}:${group}`;
        reportProblem({ id, code: STORAGE_TRANSFER_PROBLEM_CODES.configuration, severity: 'error',
          title: 'Storage initial fill inactive', componentType: 'StorageLocations',
          detail: `${storage.node.name}: Group ${group} has no StorageTransfer; initial fill stays inactive.` });
        ids.push(id);
      }
    }
    return () => { for (const id of ids) clearProblem(id); };
  }
  onDeactivate(): void {
    this.installGeneration++;
    this.offTransferEvents?.(); this.offTransferEvents = undefined;
    this.offBehavior?.(); this.offBehavior = undefined;
    this.off?.(); this.off = undefined;
  }
  dispose(): void { this.onDeactivate(); this.context = undefined; }
}
