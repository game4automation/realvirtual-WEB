// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * ConnectNoDataNotice — "connected, but no values received" (plan-562 F10).
 *
 * The other silence from the customer case: the gateway was green, every signal
 * had a value (the default value of a tag that was never found), and the viewer
 * kept simulating. The verdict itself lives in `connect-no-data-watch.ts`; this
 * component is only its face plus the one action that helps — the CONNECT log,
 * which is where the worker already wrote down WHY nothing arrives.
 *
 * It is driven by the status poll, not by a timer of its own: every successful
 * `/status` stamps `lastStatusUpdate`, so the store notifies on the same 2 s
 * cadence the watch needs, and the window is measured in `viewer.simTime` — a
 * paused simulation does not accuse the interface of anything.
 *
 * One warning tile per interface in the existing `messages` surface. A tile
 * disappears on the next status poll as soon as its verdict clears.
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Box, Button, IconButton } from '@mui/material';
import { Close } from '@mui/icons-material';
import type { UISlotProps } from '../rv-ui-plugin';
import type { SignalStore } from '../engine/rv-signal-store';
import { useUIVisible } from './ui-context-store';
import { getConnectSnapshot, subscribeConnectStore } from './connect-state';
import type { ConnectSnapshot } from './connect-types';
import { getDriveSpeedOverride } from '../engine/rv-speed-override';
import { isSimLoadFresh } from '../engine/rv-sim-load-meter';
import {
  connectNoDataWatch,
  SimRunningClock,
  NO_DATA_REASON_TEXT,
  type NoDataHit,
  type NoDataInterfaceInput,
} from './connect-no-data-watch';
import {
  CONNECT_OPEN_LOG_COMMAND,
  ensureConnectCommandsRegistered,
} from './connect-commands';
import { commandRegistry } from './rv-command-registry';
import { TileCard } from './TileCard';
import { INK_MID } from './shared-sx';

/** The visibility element id, so a deploy can switch the notice off. */
export const CONNECT_NO_DATA_NOTICE_ID = 'connect-no-data-notice';

/**
 * Interfaces the watch may judge: connected gateway, and a worker that actually
 * reports a read health. Everything else is excluded here rather than inside the
 * watch, so "no readHealth means never a notice" is one visible line.
 */
export function noDataWatchInterfaces(
  snap: ConnectSnapshot,
  store?: Pick<SignalStore, 'getWriterInventory'> | null,
): NoDataInterfaceInput[] {
  // CONNECT's stream writes through this named interface writer. Registration,
  // local simulation and operator forces must never count as received values.
  const received = new Set((store?.getWriterInventory() ?? [])
    .filter((entry) => entry.writerKind === 'interface'
      && entry.writerId === 'interface:websocket-realtime' && entry.writeCount > 0)
    .map((entry) => entry.signal));
  const rows: NoDataInterfaceInput[] = [];
  for (const iface of snap.interfaces) {
    const status = snap.interfaceStatus[iface.id];
    const health = status?.readHealth;
    if (!status || !health) continue;
    const topics = iface.topics ?? [];
    const sparkplugOnly = iface.type === 'MQTT'
      && topics.length > 0
      && topics.every((topic) => topic.mode === 'SparkplugB');
    const boundSignals = new Set(sparkplugOnly
      ? topics.flatMap((topic) => topic.signals ?? []).map((signal) => signal.name)
      : []);
    const receivedTags = [...boundSignals].filter((name) => received.has(name)).length;
    rows.push({
      id: iface.id,
      status: status.status,
      sparkplugOnly,
      boundReadTags: sparkplugOnly ? Math.max(health.boundReadTags, boundSignals.size) : health.boundReadTags,
      tagsWithValidValue: sparkplugOnly ? Math.max(health.tagsWithValidValue, receivedTags) : health.tagsWithValidValue,
      progress: health.progress,
      workerGeneration: health.workerGeneration,
      progressIsPeriodic: health.progressIsPeriodic,
      signalIssues: status.signalIssues?.length ?? 0,
    });
  }
  return rows;
}

/** "`PLCSIM_1` · no readable signals bound · 12 signal issues" */
export function describeNoDataHit(hit: NoDataHit): string {
  const parts = [hit.interfaceId, NO_DATA_REASON_TEXT[hit.reason]];
  if (hit.signalIssues > 0) {
    parts.push(`${hit.signalIssues} signal issue${hit.signalIssues === 1 ? '' : 's'}`);
  }
  return parts.join(' · ');
}

/** simTime → running seconds at 1× pace (the simulation speed must not shorten the window). */
const noDataRunningClock = new SimRunningClock();

/** plan-2676 D10: the factor simTime runs at - the reached one when measured, else the requested one. */
function simTimeFactor(viewer: UISlotProps['viewer']): number {
  const load = viewer.simLoad;
  return load && isSimLoadFresh(load, performance.now()) && load.loopPace > 0 ? load.loopPace : getDriveSpeedOverride();
}

export function ConnectNoDataNotice({ viewer }: UISlotProps) {
  const visible = useUIVisible(CONNECT_NO_DATA_NOTICE_ID);
  const snap = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  // Dismissals live in the watch (once per interface AND worker generation), so
  // the component needs its own nudge to re-render after one.
  const [dismissals, setDismissals] = useState(0);

  useEffect(() => { ensureConnectCommandsRegistered(); }, []);

  const connected = snap.state === 'connected' && !snap.gatewayUnreachable;
  const hits = useMemo(
    () => connectNoDataWatch.update({
      simTime: noDataRunningClock.advance(viewer.simTime ?? 0, simTimeFactor(viewer)),
      connected,
      interfaces: noDataWatchInterfaces(snap, viewer.signalStore),
    }),
    // `dismissals` is a deliberate dependency: dismissing changes nothing in the
    // snapshot, but it must change what the watch returns on the next read.
    [snap, connected, viewer, dismissals],
  );

  const dismiss = useCallback((hit: NoDataHit) => {
    connectNoDataWatch.dismiss(hit.interfaceId, hit.workerGeneration);
    setDismissals((n) => n + 1);
  }, []);

  const openLog = useCallback(() => {
    void commandRegistry.execute(CONNECT_OPEN_LOG_COMMAND, {}, { origin: 'ui', viewer });
  }, [viewer]);

  if (!visible || hits.length === 0) return null;

  return (
    <Box
      data-ui-panel
      data-testid="connect-no-data-notice"
      role="status"
      aria-live="polite"
      sx={{ display: 'flex', flexDirection: 'column', gap: 1, pointerEvents: 'auto' }}
    >
      {hits.map((hit) => (
        <TileCard
          key={`${hit.interfaceId}|${hit.workerGeneration}`}
          title="Connected, but no values received."
          subtitle={describeNoDataHit(hit)}
          severity="warning"
          icon="info"
          timestamp={hit.interfaceId}
          actions={<>
            <Button size="small" variant="outlined" onClick={(event) => { event.stopPropagation(); openLog(); }}>
              Open log
            </Button>
            <IconButton
              size="small"
              aria-label="Dismiss no data notice"
              onClick={(event) => { event.stopPropagation(); dismiss(hit); }}
              sx={{ p: 0.25, color: INK_MID }}
            >
              <Close sx={{ fontSize: 14 }} />
            </IconButton>
          </>}
        />
      ))}
    </Box>
  );
}
