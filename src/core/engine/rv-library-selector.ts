// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { loadSchemaFromSpec, registerComponent, removeComponentInstance, type ComponentContext, type RVComponent } from './rv-component-registry';
import { isAssetSocket } from './rv-asset-socket';
import { LIBRARY_SELECTOR_SOURCE } from '../library/library-selector-source';
import { clearProblem, reportProblem } from '../hmi/problems-store';

export const LIBRARY_SELECTOR_PROBLEM_CODES = {
  noSocket: 'library-selector-no-socket', unsupported: 'library-selector-source-unsupported',
};

/** Authoring tool only; the socket owns its current reference. No simulation or selection state is stored. */
export class RVLibrarySelector implements RVComponent {
  isOwner = true;
  Source = LIBRARY_SELECTOR_SOURCE;
  Collection = '';
  Search = '';
  private context?: ComponentContext;
  private ids: string[] = [];
  private off?: () => void;
  constructor(readonly node: Object3D) {}
  init(context: ComponentContext): void {
    this.off?.();
    this.context = context;
    this.off = context.events?.on('model-cleared', () => this.dispose());
    this.reapplyConfig();
  }
  reapplyConfig(): void {
    for (const id of this.ids.splice(0)) clearProblem(id);
    if (!this.context) return;
    const address = this.context.registry.getAddressForNode(this.node);
    const path = this.context.registry.getPathForNode(this.node) ?? undefined;
    // Nodes are indexed before init. Never use a display name or a bare per-file ID as identity.
    if (!address) return;
    const report = (code: string, title: string, detail: string) => {
      const id = `${code}:${address}`;
      this.ids.push(id);
      reportProblem({ id, code, title, detail, severity: 'error', nodePath: path });
    };
    if (!isAssetSocket(this.node)) report(LIBRARY_SELECTOR_PROBLEM_CODES.noSocket, 'Library selector needs an AssetSocket',
      'Add AssetSocket to the same node as LibrarySelector.');
    if (this.Source !== LIBRARY_SELECTOR_SOURCE) report(LIBRARY_SELECTOR_PROBLEM_CODES.unsupported, 'Library selector source is unsupported',
      `This version supports only ${LIBRARY_SELECTOR_SOURCE}. Stored Source: ${this.Source}`);
  }
  dispose(): void {
    this.off?.(); this.off = undefined;
    for (const id of this.ids.splice(0)) clearProblem(id);
    this.context = undefined;
    removeComponentInstance(this.node, this);
  }
}

registerComponent({ type: 'LibrarySelector', schema: loadSchemaFromSpec('LibrarySelector'),
  capabilities: { authorable: true }, create: node => new RVLibrarySelector(node) });
