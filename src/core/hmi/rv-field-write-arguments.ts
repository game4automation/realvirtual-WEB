// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** A scalar argument or a field-keyed patch argument, declared by the filtered view. */
export type FieldWriteArgument = string | { readonly argument: string; readonly shape: 'field-map' };
export type FieldCommandWriter = { command: string; resetArgs?: (value: unknown) => Record<string, unknown> } & (
  { args: (value: unknown) => Record<string, unknown>; argument?: never }
  | { argument: FieldWriteArgument; args?: never }
);

export function fieldWriteArguments(argument: FieldWriteArgument, field: string, value: unknown): Record<string, unknown> {
  return typeof argument === 'string' ? { [argument]: value } : { [argument.argument]: { [field]: value } };
}
