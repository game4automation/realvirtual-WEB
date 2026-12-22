// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import type { StringConstraintFields } from './rv-string-constraints.mjs';

export interface StringConstraintField extends StringConstraintFields {
  name: string;
  aliases: string[];
  nullable: boolean;
}
export interface StringConstraintIndexEntry {
  fields: StringConstraintField[];
  lists: { name: string; aliases: string[]; itemFields: StringConstraintField[] }[];
}
export function buildStringConstraintIndex(doc: {
  $defs?: Record<string, object>;
  components?: Record<string, unknown>;
  structure?: Record<string, unknown>;
  signals?: Record<string, unknown>;
  logicSteps?: Record<string, unknown>;
  recording?: Record<string, unknown>;
  connections?: Record<string, unknown>;
}): Map<string, StringConstraintIndexEntry>;
