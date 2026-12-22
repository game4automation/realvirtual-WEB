// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** The neutral placeholder a redaction writes in place of a register name. */
export const REDACTION_PLACEHOLDER: '[customer]';
/** Generic words of a slug or display name that are not a customer name by themselves. */
export const GENERIC_REGISTER_WORDS: readonly string[];
/** The private sibling root that holds `customers/`, or `null`. */
export function findRegisterRoot(webRoot?: string): string | null;
/** Names the register declares (sorted, lower case); `[]` without a register. */
export function registerNames(privateRoot: string | null): string[];
/** `text` with every whole-word, case-insensitive occurrence of a name replaced by the placeholder. */
export function redactRegisterNames(text: string, names: readonly string[]): string;
/** Path of the vendor/product exceptions inside the private sibling. */
export const VENDOR_EXCEPTIONS_FILE: 'tests/fixtures/customer-names-public.json';
/** The private vendor/product exceptions: name -> reason (empty without the file). */
export function vendorExceptionNames(privateRoot: string | null): Record<string, string>;
/** The names the guards check: the register names without the vendor/product exceptions. */
export function checkedRegisterNames(privateRoot: string | null): string[];
