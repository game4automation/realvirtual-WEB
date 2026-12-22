// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

type Qualifier = { providerId?: string | null; sourceId?: string | null };
export function isQualifiedRef(ref: Qualifier | null | undefined): boolean;
export function scopeOfQualifiedRef(ref: Qualifier | null | undefined): { providerId: string; sourceId: string } | null;
