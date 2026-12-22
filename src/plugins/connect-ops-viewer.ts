// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The CONNECT operations as the full viewer loads them: `connect-config-ops.ts` plus the viewer-only observers
 * that chunk must not import itself. The embed reaches `connect-config-ops.ts` and ratchets every HMI module
 * in its graph (`tests/embed-lazy-core-imports.node.test.ts`), so this module, which the embed never reaches,
 * installs them when it loads. `connect-plugin.tsx` loads the operations through it (status poll and
 * auto-connect), so they are installed whenever a gateway is connected, the only time CONNECT can refuse a write.
 *
 * plan-2404 P6: the name-conflict Problems entry (`connect-name-conflict.ts`).
 */

import { setConnectInterfaceWriteObserver } from '../core/hmi/connect-config-ops';
import { connectNameConflictObserver } from '../core/hmi/connect-name-conflict';

export * from '../core/hmi/connect-config-ops';

setConnectInterfaceWriteObserver(connectNameConflictObserver);
