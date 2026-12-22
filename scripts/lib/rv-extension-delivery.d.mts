// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

//! Types for scripts/lib/rv-extension-delivery.mjs (plan-2329). Sibling declaration file,
//! the established answer in this repo for a .mjs imported from a .ts test.

/** The part of a customer register entry the hosted extension stager reads. */
export interface ExtensionCustomer {
  customer?: string;
  extensions?: { enabled?: unknown; source?: unknown } | null;
}

/** A form problem of `extensions.source` (must be `extensions/<own customer slug>`), or null. */
export declare function extensionSourceProblem(customer: ExtensionCustomer | null | undefined): string | null;

/**
 * Copies the clean, tracked files of the customer's `extensions.source` (inside the private tree)
 * into `destination`. Returns null when the register does not enable extensions; throws on a
 * dirty tree, links/junctions, a foreign or escaping source, forbidden files or secret content.
 * A falsy `destination` validates without copying.
 */
export declare function stageExtensions(
  privateRoot: string,
  destination: string | null | undefined,
  customer: ExtensionCustomer | null | undefined,
): string | null | undefined;
