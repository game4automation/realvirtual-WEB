// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState } from 'react';
import { IconButton, Tooltip } from '@mui/material';
import { HomeOutlined } from '@mui/icons-material';
import { getProjectStore } from '../project/project-store';
import { BUNDLED_REGISTRY_TIMEOUT_MS } from '../project/rv-bundled-registry';
import { INK_HIGH } from './shared-sx';

export default function GameHomeButton() {
  const [hasDemo, setHasDemo] = useState(false);

  useEffect(() => {
    // The registry always has a demo entry, even on a deploy without its project.json.
    const registry = getProjectStore().getBundledRegistry();
    let active = true;
    const timer = setTimeout(() => { active = false; }, BUNDLED_REGISTRY_TIMEOUT_MS);
    void registry.ready.then(async () => {
      if (!active) return;
      const manifest = await registry.demo().backend.readManifest();
      if (active && manifest) setHasDemo(true);
    }).catch(() => { /* An unreadable demo has no destination. */ })
      .finally(() => clearTimeout(timer));
    return () => { active = false; clearTimeout(timer); };
  }, []);

  if (!hasDemo) return null;
  return (
    <Tooltip title="Back to demos" placement="right">
      <IconButton
        component="a"
        href={new URL('?welcome=open', window.location.href).href}
        aria-label="Back to demos"
        sx={{
          position: 'fixed', width: 44, height: 44,
          top: 'calc(8px + env(safe-area-inset-top, 0px))',
          left: 'calc(8px + env(safe-area-inset-left, 0px))',
          bgcolor: 'background.paper', backdropFilter: 'blur(calc(8px * var(--rv-ui-blur-scale, 1)))',
          color: INK_HIGH,
          '&:hover': { bgcolor: 'background.paper' },
        }}
      >
        <HomeOutlined fontSize="small" />
      </IconButton>
    </Tooltip>
  );
}
