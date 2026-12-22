// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { uiMetaOf } from '../engine/rv-ui-meta';

/** Whether any of the known fields has loaded group metadata. */
export function hasFieldGroups(type: string, fields: readonly string[]): boolean {
  return fields.some(field => !!(uiMetaOf(type, field)?.group || uiMetaOf(type, field)?.advanced));
}
