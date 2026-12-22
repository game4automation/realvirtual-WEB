// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { Behavior } from '../core/behaviors';
import type { RVViewer } from '../core/rv-viewer';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { PluginContext } from '../core/rv-plugin-context';
import { transientGeneratedSignalRemoval } from '../core/behavior-generated-signals';
import { RV_PLACEMENT_DISABLED_KEY } from '../core/engine/rv-authored-keys';

/** Shared lazy lifecycle; the engine retains ownership of Source/Sink execution. */
export class MaterialFlowBehaviorPlugin implements RVViewerPlugin {
  readonly core = true;
  private context?: PluginContext;
  private release?: () => void;
  private offs: Array<() => void> = [];
  private generation = 0;
  private readonly bound = new Set<Object3D>();

  constructor(readonly id: string, private readonly type: string, private readonly behavior: Behavior) {}

  init(_viewer: RVViewer, context?: PluginContext): void {
    this.context = context;
    this.install();
  }
  onActivate(): void { this.install(); }

  private install(): void {
    const context = this.context;
    if (!context || this.release) return;
    this.release = context.registerBehavior?.(this.type, {
      ...this.behavior,
      bind: rv => {
        this.behavior.bind(rv);
        this.bound.add(rv.root);
        rv.onDispose(() => this.bound.delete(rv.root));
      },
    }, transientGeneratedSignalRemoval);
    if (!this.release) return;
    this.offs = [
      context.events.on('model-loaded', () => this.afterSceneReady()),
      context.events.on('scene-loaded', () => this.afterSceneReady()),
      context.events.on('layout-content-added', ({ root }) => root.traverse(node => this.bind(node))),
      context.events.on('layout-content-removed', ({ root }) => root.traverse(node => this.unbind(node))),
      context.events.on('editor-structure-changed', ({ rebuiltRoots }) => {
        for (const node of this.bound) {
          if (!context.nodes?.getPathForNode(node) || !this.eligible(node)) this.unbind(node);
        }
        if (rebuiltRoots) {
          for (const root of rebuiltRoots) root.traverse(node => this.bind(node));
        } else context.scene.eachNode(node => this.bind(node));
      }),
      context.events.on('model-cleared', () => this.clear()),
    ];
    this.afterSceneReady();
  }

  private eligible(node: Object3D): boolean {
    if (node.userData.realvirtual?.[this.type] == null) return false;
    for (let current: Object3D | null = node; current; current = current.parent) {
      if (current.userData[RV_PLACEMENT_DISABLED_KEY] === true) return false;
    }
    return true;
  }
  private bind(node: Object3D): void {
    if (this.release && this.eligible(node) && this.context?.nodes?.getPathForNode(node)) {
      this.context.bindPayloadType?.(node, this.type);
    }
  }
  private unbind(node: Object3D): void { this.context?.releasePayloadType?.(node, this.type); }
  private afterSceneReady(): void {
    const context = this.context, generation = ++this.generation;
    if (!context) return;
    void context.whenSceneReady().then(() => {
      if (this.context === context && this.release && generation === this.generation) {
        context.scene.eachNode(node => this.bind(node));
      }
    });
  }
  private clear(): void {
    ++this.generation;
    for (const node of this.bound) this.unbind(node);
    this.bound.clear();
  }
  onDeactivate(): void {
    for (const off of this.offs.splice(0)) off();
    this.clear();
    this.release?.(); this.release = undefined;
  }
  dispose(): void { this.onDeactivate(); this.context = undefined; }
}
