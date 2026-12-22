// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { DeliveryProfile, TierManifest } from '../_workspace-lib.mjs';

export function resolveTier(manifest: TierManifest, path: string): { tier: string; feature?: string | null };
/** Tier of one manifest registration, resolved from its adapter file. */
export function featureTier(manifest: TierManifest, feature: string): string;
export function deliverableFeatures(manifest: TierManifest, gates: Record<string, any> | null, profile: DeliveryProfile, audience?: string): string[];
/** Returns a path predicate, subtracting shared source ownership from withheld globs. */
export function deliverableSourceExcludes(manifest: TierManifest, profile: DeliveryProfile, audience?: string): (path: string) => boolean;
