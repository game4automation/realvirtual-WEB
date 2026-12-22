// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Keep stored-handle probes from flooding the browser on dashboard open. */
export async function probeRows<T>(rows: readonly T[], probe: (row: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(3, rows.length) }, async () => {
    while (next < rows.length) {
      const row = rows[next++];
      await probe(row);
    }
  }));
}
