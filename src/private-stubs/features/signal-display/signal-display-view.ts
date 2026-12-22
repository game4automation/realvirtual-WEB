// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandImpl } from '../../../core/hmi/rv-command-registry';

// Community has the command descriptors but no SignalDisplay implementation.
export const impls: Readonly<Record<string, CommandImpl<never, unknown> | undefined>> = {};
