// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Read-only schema queries load metadata, never activate component features.
 * IntegratedReference only; extending this exception awaits Vincent's decision. */
import definitions from '../../../schema/v1/rv-odt.deferred.json';
import { loadSchemaFromSpec } from './rv-component-registry';

export function ensureDeferredComponentSchema(): void {
  loadSchemaFromSpec('IntegratedReference', definitions.IntegratedReference);
}
