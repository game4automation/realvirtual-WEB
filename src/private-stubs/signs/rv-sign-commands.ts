// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { CommandImpl } from '../../core/hmi/rv-command-registry';
/** Community seam (plan-2480): the sign catalogue and its commands are commercial; nothing is loaded. */
export const placeSignImpl: CommandImpl<never, unknown> | null = null;
export const signCatalogImpl: CommandImpl<never, unknown> | null = null;
export const chooseSignImpl: CommandImpl<never, unknown> | null = null;
