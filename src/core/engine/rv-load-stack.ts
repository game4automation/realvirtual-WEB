// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D, Vector3 } from 'three';
import { LoadStackSourceVisibility } from './rv-load-stack-source-visibility';
import { NodeRegistry } from './rv-node-registry';
import {
  applySchema, getSchemaDefaults, loadSchemaFromSpec, registerComponent, removeComponentInstance,
} from './rv-component-registry';
import type { ComponentContext, RVComponent } from './rv-component-registry';

export interface LoadStackColor { Key: string; Color: string }

type TemplateListener = (config: RVLoadStack, disposed: boolean) => void;
const templateListeners = new Set<TemplateListener>();

/** Ready/configured instances only: editor additions use reapplyConfig, loads use init. */
export function subscribeLoadStackTemplates(listener: TemplateListener): () => void {
  templateListeners.add(listener);
  return () => { templateListeners.delete(listener); };
}

/** Authored stack configuration; the lazy feature alone creates and owns all model drawing objects. */
export class RVLoadStack implements RVComponent {
  static readonly schema = loadSchemaFromSpec('LoadStack');
  isOwner = true;
  CountPath!: string;
  ItemsPath!: string;
  KeyPath!: string;
  /** Stored length/width/height mm; readSizeExtents owns runtime interpretation. */
  CartonSize!: Vector3;
  Rows!: number;
  Columns!: number;
  Gap!: number;
  LayerGap!: number;
  /** Unity position in mm (Y up); applySchema reads the (0, 144, 0) default and converts once. */
  Offset!: Vector3;
  MaxCount!: number;
  CartonMesh: Object3D | null = null;
  Colors!: LoadStackColor[];
  DefaultColor!: string;
  private readonly listeners = new Set<(field?: string, disposed?: boolean) => void>();
  private disposed = false;
  private readonly sourceVisibility: LoadStackSourceVisibility;

  constructor(readonly node: Object3D) {
    this.sourceVisibility = new LoadStackSourceVisibility(node);
    applySchema(this as unknown as Record<string, unknown>, RVLoadStack.schema, getSchemaDefaults('LoadStack'));
  }

  /** MaxCount also caps a partially filled last layer. Never an authored value. */
  get Capacity(): number { return this.MaxCount; }
  set Capacity(_value: number) { /* Ignore stale serialized readouts; capacity is always derived. */ }
  getLiveState(): Record<string, unknown> { return { Capacity: this.Capacity }; }

  /** JSON-safe schema snapshot for component queries; references use display paths. */
  getQueryState(): Record<string, unknown> {
    const vector = ({ x, y, z }: Vector3) => ({ x, y, z });
    return {
      CountPath: this.CountPath, ItemsPath: this.ItemsPath, KeyPath: this.KeyPath,
      CartonSize: vector(this.CartonSize), Rows: this.Rows, Columns: this.Columns,
      Gap: this.Gap, LayerGap: this.LayerGap, Offset: vector(this.Offset),
      MaxCount: this.MaxCount, Capacity: this.Capacity,
      CartonMesh: this.CartonMesh ? {
        type: 'ComponentReference', path: NodeRegistry.computeNodePath(this.CartonMesh), componentType: '',
      } : null,
      Colors: this.Colors.map(({ Key, Color }) => ({ Key, Color })), DefaultColor: this.DefaultColor,
    };
  }
  // Drawing is owned by the lazy feature runtime; init only maintains its source marker.
  init(_context: ComponentContext): void { this.disposed = false; this.reapplyConfig(); }

  /** Bind before drawing; dropping a load leaves its source hidden until the template changes. */
  bindCloneSource(parent: Object3D, template: Object3D): () => void {
    return this.sourceVisibility.bind(parent, template);
  }

  subscribeChanges(listener: (field?: string, disposed?: boolean) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  reapplyConfig(field?: string): void {
    this.sourceVisibility.select(this.CartonMesh);
    for (const listener of templateListeners) listener(this, false);
    for (const listener of this.listeners) listener(field);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sourceVisibility.dispose();
    for (const listener of templateListeners) listener(this, true);
    for (const listener of this.listeners) listener(undefined, true);
    this.listeners.clear();
    removeComponentInstance(this.node, this);
  }
}

registerComponent({
  type: 'LoadStack', schema: RVLoadStack.schema,
  capabilities: {
    authorable: true, needsOwnNode: true, ownsMaterial: true,
    ui: { badge: '#4dd0e1', filter: 'Load stacks', category: 'transport' },
  },
  create: node => new RVLoadStack(node),
});
