// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { CommandImpl } from '../../core/hmi/rv-command-registry';

/** Community discovery keeps the command ids, but supplies no planner bodies. */
export const impls: Readonly<Record<string, CommandImpl<never, unknown> | undefined>> = {};
