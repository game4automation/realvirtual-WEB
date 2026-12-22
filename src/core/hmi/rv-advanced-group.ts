// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** A symbol cannot collide with any authored group name. */
export const ADVANCED_GROUP = Symbol('Advanced');
export type FieldGroupKey = string | typeof ADVANCED_GROUP;
