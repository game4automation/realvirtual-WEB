// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import {
  registerComponent, registerComponentSchema,
} from '@rv/core/engine/rv-component-registry';
import type {
  ComponentContext, ComponentSchema, RVComponent,
} from '@rv/core/engine/rv-component-registry';

const type = 'ExampleExtensionComponent';
const schema: ComponentSchema = {
  Length: { type: 'number', unit: 'mm', default: 100 },
  IsActive: { type: 'boolean', default: true },
  // Boolean signals have no physical unit and need no scale field.
  Enabled: { type: 'componentRef', signal: 'PLCOutputBool', default: null },
};

export class ExampleComponent implements RVComponent {
  isOwner = true;
  Length = 100;
  IsActive = true;
  Enabled: RVComponent | null = null;

  constructor(readonly node: Object3D) {}

  init(context: ComponentContext): void {
    // Step 2: all components exist and references have been resolved.
    context.registry.register(type, context.registry.getPathForNode(this.node) ?? '', this);
  }

  dispose(): void {
    // No owned runtime resources. Safe on repeated teardown.
    this.Enabled = null;
  }
}

// Import-time registration happens before model preparation / bake.
registerComponentSchema(type, schema, { authorable: true });
registerComponent({
  type,
  schema,
  capabilities: { authorable: true },
  create: (node) => new ExampleComponent(node),
});
