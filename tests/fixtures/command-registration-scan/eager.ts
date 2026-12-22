// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { implementation, type Args } from './implementation';

declare const commandRegistry: { register<T>(desc: { eagerImpl: T }): void };
commandRegistry.register<typeof implementation>({ eagerImpl: implementation });
export type Input = Args;
