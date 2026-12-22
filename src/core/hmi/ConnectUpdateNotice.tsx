// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * ConnectUpdateNotice — the one line that says a newer CONNECT exists (plan-363 Phase 8).
 *
 * Sits in the ConnectPanel header among the other operational truths (active profile, historian
 * fault), because "the gateway you are talking to is out of date" is one of them: it is visible
 * without opening a window, and it points at the place that can act on it.
 *
 * Everything about it is deliberately cheap. It issues **no request of its own**: the running
 * version arrives with the `/health` the panel already performs, and the available one with the
 * release-manifest probe `ConnectDownloadLinks` already runs once per session. The `/update/status`
 * endpoint is never touched here — plan-343 T26 pins this panel to zero `/update/` traffic, open or
 * closed, and that contract stands.
 *
 * It is also strictly an announcement: nothing here starts an update. The whole line is one button
 * (message and action are the same target) and it opens the CONNECT settings window, where the
 * plan-343 flow asks for an explicit confirmation before anything is downloaded or swapped.
 *
 * When the installation cannot update itself, the line does not fall silent — it says why, or,
 * when the gateway is too old to name a reason, offers the manual download instead. An operator who
 * can see that something newer exists must always be given a way to get there.
 */

import { useSyncExternalStore } from 'react';
import { Box, Typography, Button } from '@mui/material';
import { subscribeConnectStore, getConnectSnapshot } from './connect-state';
import { useConnectDownloads } from './use-connect-downloads';
import { resolveUpdateAvailability } from './connect-update-available';
import { connectUpdateStore } from './connect-update-store';
import { FS, INK_MID } from './shared-sx';

// One quiet link, wrapping within the panel even for long version strings.
const ACTION_SX = {
  minWidth: 0,
  maxWidth: '100%',
  p: 0,
  fontSize: FS.label,
  lineHeight: 1.4,
  textTransform: 'none',
  color: INK_MID,
  textAlign: 'left',
  justifyContent: 'flex-start',
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
  textDecoration: 'underline',
  '&:hover': { textDecoration: 'underline' },
  '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' },
} as const;

export function ConnectUpdateNotice({ onOpenSettings, compact = false }: {
  onOpenSettings: (trigger: HTMLElement) => void; compact?: boolean;
}) {
  const snap = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const updates = useSyncExternalStore(connectUpdateStore.subscribe, connectUpdateStore.getSnapshot);
  const { stable } = useConnectDownloads();

  const availability = resolveUpdateAvailability({
    runningVersion: snap.serverVersion,
    available: stable,
    updateSupported: snap.updateSupported,
    updateReason: snap.updateReason,
  });
  const overviewAvailable = updates.overview?.entries.some(entry => entry.updateAvailable);
  if (compact) {
    if (!availability && !overviewAvailable) return null;
    const label = availability
      ? `Update available - ${availability.runningVersion} → ${availability.availableVersion}` : 'Update available';
    return <Button size="small" variant="text" aria-label={label}
      title={availability?.reasonSentence ? `${label} - ${availability.reasonSentence}` : label}
      sx={{ ...ACTION_SX, whiteSpace: 'nowrap', flexShrink: 0 }}
      onClick={event => onOpenSettings(event.currentTarget)}>Update available</Button>;
  }
  if (overviewAvailable) {
    return <Button size="small" variant="text" sx={ACTION_SX} onClick={event => onOpenSettings(event.currentTarget)}>Update available</Button>;
  }
  if (!availability) return null;

  const versions = `Update available - ${availability.runningVersion} → ${availability.availableVersion}`;

  // The whole announcement is the control: message and action are one target, so there is no
  // sentence-plus-link to read in two steps and nothing left to align against each other.
  if (availability.supported) {
    return (
      <Box sx={{ display: 'flex', mt: 0.25, minWidth: 0 }}>
        <Button
          size="small"
          variant="text"
          onClick={event => onOpenSettings(event.currentTarget)}
          title={versions}
          sx={ACTION_SX}
        >
          {versions}
        </Button>
      </Box>
    );
  }

  if (!availability.reasonSentence) {
    // An older gateway reports neither support nor a reason. Naming a newer build without any
    // route to it would be a dead end, so the manual download stands in for the missing flow.
    return (
      <Box sx={{ display: 'flex', mt: 0.25, minWidth: 0 }}>
        <Button
          component="a"
          href={availability.downloadUrl}
          target="_blank"
          rel="noreferrer"
          size="small"
          variant="text"
          title={`${versions} - download`}
          sx={ACTION_SX}
        >
          {versions}
        </Button>
      </Box>
    );
  }

  // The automatic route is closed and the gateway said why. Nothing here is clickable, so the row
  // stays plain text, with the full reason wrapping below the versions.
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, mt: 0.25, minWidth: 0 }}>
      <Typography sx={{ fontSize: FS.label, color: INK_MID, lineHeight: 1.4, overflowWrap: 'anywhere' }}>
        {versions}
      </Typography>
      <Typography
        title={availability.reasonSentence}
        sx={{
          fontSize: FS.label, color: INK_MID, lineHeight: 1.4, minWidth: 0,
          overflowWrap: 'anywhere',
        }}
      >
        {availability.reasonSentence}
      </Typography>
    </Box>
  );
}
