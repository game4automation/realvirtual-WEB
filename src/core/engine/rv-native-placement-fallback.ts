// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { BakedAsset } from './rv-bake-chunk';
/** Per-request result, never metadata on the shared bake. Display consumers
 * retain saved geometry; editing consumers receive the original refusal. */
export type ParametricBakeResult = BakedAsset | { fallbackAsset: BakedAsset; consentRequired: unknown };
