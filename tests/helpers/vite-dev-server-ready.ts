// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/**
 * Readiness of a Vite dev server that a node test starts for its own browser page (LOP #662).
 *
 * On a cold optimizer cache Vite holds every pre-bundled dependency request until its dependency
 * scan and the first optimizer run are done. A page opened right after `listen()` therefore waits
 * for the whole cold optimization inside the first test (page.goto 30 s, waitForFunction 90 s); in
 * the community staging tree the cache is cold on every precheck. This moves that work into the
 * test's setup: transform the page's entry with its static import graph, let the crawl settle and
 * wait until every discovered dependency is committed. It waits for readiness, it changes no budget.
 */
import { createLogger, type Logger, type ViteDevServer } from 'vite';

/** Warm the entries and wait until the client environment's dependency optimizer has committed. */
export async function waitForDevServerReady(vite: ViteDevServer, entries: string[]): Promise<void> {
  const env = vite.environments.client;
  await Promise.all(entries.map(url => env.warmupRequest(url)));
  await env.waitForRequestsIdle();
  // Each round awaits only processing promises not awaited before. A closed server (the hook timed out and
  // afterAll ran) settles them without committing, so they stay listed: no new promise ends the loop
  // instead of spinning on settled ones.
  const awaited = new WeakSet<Promise<void>>();
  for (;;) {
    const optimizer = env.depsOptimizer;
    if (!optimizer) return;
    await optimizer.scanProcessing;
    const fresh = Object.values(optimizer.metadata.discovered)
      .map(info => info.processing)
      .filter((processing): processing is Promise<void> => !!processing && !awaited.has(processing));
    if (fresh.length === 0) return;
    for (const processing of fresh) awaited.add(processing);
    await Promise.all(fresh);
  }
}

/**
 * Logger that records dependencies the server pre-bundled only after it started. Each one reloads a
 * page under a running test; a test asserts the list is empty, the fix is an optimizeDeps.include entry.
 */
export function lateDependencyLogger(lateDependencies: string[]): Logger {
  const logger = createLogger();
  const info = logger.info.bind(logger);
  logger.info = (message, options) => {
    const late = /new dependencies optimized: (.+)/.exec(message.replace(/\u001b\[[0-9;]*m/g, ''));
    if (late) lateDependencies.push(...late[1].split(',').map(name => name.trim()));
    info(message, options);
  };
  return logger;
}
