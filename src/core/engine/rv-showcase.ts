// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { loadSchemaFromSpec, registerComponent, setComponentInstance, type RVComponent } from './rv-component-registry';

export class RVShowcase implements RVComponent {
  static readonly schema = loadSchemaFromSpec('Showcase');
  isOwner = true;
  Category = ''; Order = 100; Featured = false; TryThis: string[] = []; HideDemoNotice = false;
  constructor(readonly node: Object3D) {}
  init(): void { this.reapplyConfig(); }
  reapplyConfig(): void {
    Object.assign(this, this.node.userData.realvirtual?.Showcase);
  }
}
registerComponent({ type: 'Showcase', displayName: 'Showcase', schema: RVShowcase.schema,
  capabilities: { authorable: true, ui: { category: 'info', filter: 'Showcases' } },
  create: node => new RVShowcase(node), afterCreate: (instance, node) => setComponentInstance(node, instance) });
