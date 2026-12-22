// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Timeout for tests that walk the static import graph of every startup entry
 * (main boot sources, viewer sources, embed) through `eagerGraphPaths`.
 *
 * Each walk reads and scans the whole start graph from disk, once per entry; on
 * origin/main 94b19a86a these tests took 5.7-6.0 s on razor (2026-12-09), above
 * vitest's 5 s default. The time is the graph walk itself, not an import
 * violation. A shared cache across tests would not help (vitest runs each file in
 * its own worker) and the walker also backs the eager pin measurement, so the
 * walk stays as it is and these tests get an explicit timeout instead
 * (fix/main-reds-2026-12-09, orchestrator order).
 */
export const STARTUP_GRAPH_TIMEOUT_MS = 30_000;
