// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

export interface StringConstraintFields {
  pattern?: string;
  patternHint?: string;
  minLength?: number;
  maxLength?: number;
}
export interface StringConstraintProperty extends StringConstraintFields {
  type?: string | string[];
  $ref?: string;
  enum?: unknown[];
  enumMap?: Record<string, unknown>;
  typeFrom?: string;
  items?: StringConstraintDefinition & { type?: string };
}
export interface StringConstraintDefinition {
  properties?: Record<string, StringConstraintProperty>;
  aliases?: Record<string, string[]>;
}
export function readStringConstraints(property: StringConstraintProperty): StringConstraintFields;
export function stringConstraintRejection(constraints: StringConstraintFields, value: string): string | null;
export function canonicalFieldName(def: StringConstraintDefinition | undefined, field: string): string;
