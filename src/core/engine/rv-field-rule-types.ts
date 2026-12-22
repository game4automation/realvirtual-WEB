// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export type Scalar = string | number | boolean | null;
export type Condition =
  | { field: string; stored: boolean }
  | { field: string; eq: Scalar }
  | { field: string; ne: Scalar }
  | { field: string; in: Scalar[] }
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition };
export type Operand = string | number | { mul: [Operand, Operand] } | { add: [Operand, Operand] };
export type Rule = (
  | { rule: 'lessThan' | 'lessOrEqual' | 'greaterThan' | 'greaterOrEqual' | 'notEqual'; left: Operand; right: Operand }
  | { rule: 'anySet'; fields: string[] }
) & { id: string; when?: Condition; message: string; severity: 'error' | 'warning' };
