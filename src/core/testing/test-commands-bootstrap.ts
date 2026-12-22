// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandRegistry } from '../hmi/rv-command-registry';
import { ensureSimWaitCommandRegistered } from '../hmi/sim-wait-command';
import { ensurePlcTestCommandRegistered } from '../hmi/plc-test-command';
import { ensureTestScopeCommandsRegistered } from './test-scope-command-descriptors';
import { ensureTestFaultCommandsRegistered } from './test-fault-commands';
import { ensureTestRunCommandsRegistered } from './test-run-command-descriptors';

/** Called by lazy consumers (MCP bridge, later the service channel); never imported eagerly, each registration is idempotent per registry. */
export function ensureTestCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  ensureTestScopeCommandsRegistered(registry);
  ensureTestFaultCommandsRegistered(registry);
  ensureSimWaitCommandRegistered(registry);
  ensurePlcTestCommandRegistered(registry);
  ensureTestRunCommandsRegistered(registry);
  // MU descriptors remain owned by the MU plugin; core never imports that plugin.
}
