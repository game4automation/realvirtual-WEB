// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState, useSyncExternalStore } from 'react';
import { Box, Button, Paper, Typography } from '@mui/material';
import { useViewer } from '../../hooks/use-viewer';
import { getSimRenderingSettings, subscribeSimRenderingSettings } from '../sim-rendering-settings-store';
import { commandRegistry } from './rv-command-registry';
import { ensureSimCommandsRegistered } from '../../plugins/sim-controller/sim-commands';
import { LEFT_PANEL_ZINDEX } from './layout-constants';

export function RenderingOffOverlay() {
  const viewer = useViewer();
  const { renderingMode } = useSyncExternalStore(subscribeSimRenderingSettings, getSimRenderingSettings);
  const [xr, setXr] = useState(() => !!(viewer.renderer as unknown as { xr?: { isPresenting: boolean } }).xr?.isPresenting);
  const [, refresh] = useState(0);
  useEffect(() => {
    const start = viewer.on('xr-session-start', () => setXr(true));
    const end = viewer.on('xr-session-end', () => setXr(false));
    return () => { start(); end(); };
  }, [viewer]);
  useEffect(() => {
    if (renderingMode !== 'off' || xr) return;
    const id = window.setInterval(() => refresh(n => n + 1), 250);
    return () => window.clearInterval(id);
  }, [renderingMode, xr]);
  if (renderingMode !== 'off' || xr) return null;
  const seconds = Math.max(0, Math.floor(viewer.simTime));
  const time = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, '0')).join(':');
  return (
    <Box data-testid="rendering-off-overlay" sx={{ position: 'fixed', top: '50%', left: '50%',
      transform: 'translate(-50%, -50%)', zIndex: LEFT_PANEL_ZINDEX + 1, pointerEvents: 'none' }}>
      <Paper sx={{ px: 3, py: 2, bgcolor: 'rgba(28,28,30,0.92)', textAlign: 'center' }}>
        <Typography>Rendering off — simulation {viewer.loop.isPaused ? 'paused' : 'running'}</Typography>
        <Typography sx={{ fontVariantNumeric: 'tabular-nums' }}>
          {time} · real-time factor {viewer.loop.clockStatus.realtimeFactor.toFixed(2)}
        </Typography>
        <Button sx={{ pointerEvents: 'auto' }} onClick={() => {
          ensureSimCommandsRegistered();
          void commandRegistry.execute('sim.rendering.set', { mode: 'full' }, { origin: 'ui', viewer });
        }}>Resume</Button>
      </Paper>
    </Box>
  );
}
