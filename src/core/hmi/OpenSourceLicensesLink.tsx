// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState } from 'react';
import { Link } from '@mui/material';
import { FS, INK_HIGH } from './shared-sx';

/** Fetch the inventory only while the containing surface is open. */
export function OpenSourceLicensesLink({ open = true }: { open?: boolean }) {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setCount(null);
    void fetch(`${import.meta.env.BASE_URL}third-party-notices.json`, { signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then((data: unknown) => {
        if (controller.signal.aborted) return;
        if (data && typeof data === 'object' && 'components' in data && Array.isArray(data.components)) {
          setCount(data.components.length);
        }
      }).catch(() => { /* The text link also works without the inventory. */ });
    return () => controller.abort();
  }, [open]);
  return (
    <Link href={`${import.meta.env.BASE_URL}THIRD-PARTY-NOTICES.txt`}
      target="_blank" rel="noopener noreferrer" underline="always"
      title="Third-party software notices" data-testid="settings-open-source-licenses"
      sx={{ color: INK_HIGH, fontSize: FS.body }}>
      Open-source licenses{count === null ? '' : ` (${count} components)`} ↗
    </Link>
  );
}
