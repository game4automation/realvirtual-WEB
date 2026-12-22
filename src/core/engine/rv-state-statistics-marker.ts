// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * StateStatistics - marker component that opens a statistics row for a node which is no material-flow component
 * (a PLC-driven robot, plan-2491). The row is created through `StatisticsManager.registerStateRow` and released when
 * the component is disposed (component removed, model cleared). The state itself is booked by the component state
 * override (ST SET_STATE, the StateSignal slot, a command); this component has no behaviour of its own.
 */

import type { Object3D } from 'three';
import type { ComponentContext, RVComponent } from './rv-component-registry';
import { loadSchemaFromSpec, registerComponent, removeComponentInstance } from './rv-component-registry';
import { getActiveStatisticsManager, type StateRowHandle } from '../material-flow/rv-statistics-manager';

export class RVStateStatistics implements RVComponent {
  static readonly schema = loadSchemaFromSpec('StateStatistics');
  isOwner = true;
  Kind = 'Component';
  private _row: StateRowHandle | null = null;
  private _offModelClear?: () => void;
  private _offModelLoaded?: () => void;
  private _key = 'StateStatistics';

  constructor(readonly node: Object3D) {}

  /** The factory records the exact extras key, including duplicate suffixes. */
  setExtrasKey(key: string): void { this._key = key; }

  init(ctx: ComponentContext): void {
    this._offModelClear?.();
    this._offModelLoaded?.();
    this._offModelClear = ctx.events?.on('model-cleared', () => this.dispose());
    // The viewer drops every row while it applies a loaded model (after the components were built): the row is opened again then.
    this._offModelLoaded = ctx.events?.on('model-loaded', () => this.reapplyConfig());
    this.reapplyConfig();
  }

  /** Opens the row (once) unless the component is switched off. */
  reapplyConfig(): void {
    this._row?.dispose();
    this._row = null;
    if (this.node.userData.realvirtual?.[this._key]?._enabled === false) return;
    const manager = getActiveStatisticsManager();
    if (!manager) return;
    this._row = manager.registerStateRow(this.node, typeof this.Kind === 'string' && this.Kind ? this.Kind : 'Component');
    this._row.setState('Idle');
  }

  dispose(): void {
    this._offModelClear?.();
    this._offModelClear = undefined;
    this._offModelLoaded?.();
    this._offModelLoaded = undefined;
    this._row?.dispose();
    this._row = null;
    removeComponentInstance(this.node, this);
  }
}

registerComponent({
  type: 'StateStatistics', schema: RVStateStatistics.schema,
  capabilities: { authorable: true, ui: { badge: '#26a69a', filter: 'Statistics', category: 'hmi' } },
  create: node => new RVStateStatistics(node),
  beforeSchema: (instance, _extras, key) => (instance as RVStateStatistics).setExtrasKey(key ?? 'StateStatistics'),
});
