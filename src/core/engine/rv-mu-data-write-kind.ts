// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { MUDataField, MUDataType } from './rv-mu-data-types';
import type { MUDataJson, MUDataPath } from './rv-mu-data-doc-types';

export type MUDataWriteKind = MUDataType | 'Json';
export interface MUDataWriteTarget {
  readonly path: MUDataPath;
  readonly fields?: readonly Readonly<MUDataField>[];
  readonly value?: MUDataJson;
}

/** G7 precedence, shared by runtime and inspector. No viewer or store dependency. */
export function resolveWriteKind(target: MUDataWriteTarget): MUDataWriteKind | undefined {
  if (target.path.length === 1 && typeof target.path[0] === 'string') {
    const field = target.fields?.find(field => field.Name === target.path[0]);
    if (field) return field.Type;
  }
  const value = target.value;
  switch (typeof value) {
    case 'boolean': return 'Bool';
    case 'string': return 'Text';
    case 'number': return 'Float';
    case 'object': return value === null ? undefined : 'Json';
    default: return undefined;
  }
}
