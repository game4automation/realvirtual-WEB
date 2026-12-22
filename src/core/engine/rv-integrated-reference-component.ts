// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Data-only provenance marker, loaded before baking a document that carries one.
 * No archive parsing, migration, reference visitation or runtime instance is needed.
 * Schema-only registration follows Group; inspector fields are all read-only. */
import { loadSchemaFromSpec, registerComponentSchema } from './rv-component-registry';
import deferred from '../../../schema/v1/rv-odt.deferred.json';

registerComponentSchema('IntegratedReference', loadSchemaFromSpec('IntegratedReference', deferred.IntegratedReference), {
  authorable: false,
  claimsNode: true,
  // E8: owned content remains movable/hideable as one part, hence a boundary.
  bake: 'chunk',
  pick: 'select',
  ui: { badge: '#78909c', filter: 'Integrated reference', category: 'info' },
});
