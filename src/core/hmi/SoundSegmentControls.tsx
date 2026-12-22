// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SoundSegment — the drive-sound switch of the bottom-right view cluster (plan-2019 §2.7).
 *
 * Producer `useSoundSegment()` hands TopBar `[]` while the scene has no `Sound`
 * component (count from the SoundSystem plugin's store, event-driven), else one
 * segment: click = on / off (`view.sound`); a right-click, or a long-press on
 * touch, toggles a small popover above it with a vertical volume slider
 * (`view.soundVolume`). The icon button is the only on / off toggle - the
 * popover has no switch of its own. Hover opens nothing (ui-surfaces W6,
 * plan-2578, Thomas 2026-12-01); Escape or a click outside closes the popover.
 *
 * Autoplay: hovering the segment preloads the audio module (invisible prefetch,
 * a named W6 exception); the pointerdown that turns sound ON creates the
 * AudioContext inside that gesture.
 */

import { useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from 'react';
import { Box, Paper, Popper, Slider, Typography } from '@mui/material';
import { VolumeOff, VolumeUp } from '@mui/icons-material';
import { useViewer } from '../../hooks/use-viewer';
import { useLongPress } from '../../hooks/use-long-press';
import type { RVViewer } from '../rv-viewer';
import { ActionSegment, DROPDOWN_Z_INDEX } from './action-group';
import { commandRegistry } from './rv-command-registry';
import { pushWindow } from './window-stack';
import { ensureViewCommandsRegistered, VIEW_SOUND_COMMAND, VIEW_SOUND_VOLUME_COMMAND } from './view-commands';
import { soundSettingsStore } from './sound-settings-store';
import { FS, INK_MID, PANEL_SURFACE, FIELD_BORDER } from './shared-sx';
import type { SoundSystemPlugin } from '../../plugins/sound-system-plugin';

/**
 * Dispatch against THIS segment's viewer. The registry's attached viewer is only
 * set once the MCP bridge or the editor ran; without it every command refuses
 * with "No viewer" (toggle greyed with that tooltip over the slider, slider dead).
 */
function execute(id: string, args: unknown, viewer: RVViewer): void {
  void commandRegistry.execute(id, args, { origin: 'ui', viewer });
}

/** Tooltip of the segment: what a click does, and where the volume is. */
export function soundSegmentTitle(enabled: boolean): string {
  return enabled
    ? 'Sound on — click to mute, right-click for volume'
    : 'Sound off — click to turn on, right-click for volume';
}

/** Loaded only when a sound-bearing model shows the view cluster. */
export function SoundSegment({ plugin }: { plugin: SoundSystemPlugin }): ReactElement {
  ensureViewCommandsRegistered();
  const viewer = useViewer();
  const settings = useSyncExternalStore(soundSettingsStore.subscribe, soundSettingsStore.getSnapshot);
  const anchorRef = useRef<HTMLDivElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  /**
   * The right-click / long-press of this pointer cycle toggled the popover. A
   * touch long-press is followed by the browser's own `contextmenu` and a
   * synthetic `click`: the pair counts once, and the click must not also mute.
   * Reset on the next pointerdown.
   */
  const volumeGesture = useRef(false);
  const toggleVolume = (): void => {
    volumeGesture.current = true;
    setOpen((o) => !o);
  };
  const longPress = useLongPress({ onLongPress: toggleVolume });

  // Escape or a pointerdown outside segment and popover closes the popover.
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent): void => {
      const t = e.target as Node;
      if (anchorRef.current?.contains(t) || popRef.current?.contains(t)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', away);
    // Escape through the shared window stack (plan-2578 W8): the volume popover
    // closes before any window below it.
    const offEscape = pushWindow({ id: 'sound-volume', kind: 'popover', layer: DROPDOWN_Z_INDEX, context: 'body', close: () => setOpen(false) });
    return () => {
      document.removeEventListener('pointerdown', away);
      offEscape();
    };
  }, [open]);

  // The pointerdown that turns sound ON is the gesture that may create the context.
  const onPointerDown = (): void => {
    if (!settings.enabled) void plugin.activateFromGesture();
  };

  const pct = Math.round(settings.volume * 100);
  return (
    <Box
      ref={anchorRef}
      // Invisible prefetch only — hover opens nothing (W6 exception by name).
      onMouseEnter={() => { void plugin.prefetch(); }}
      onFocus={() => { void plugin.prefetch(); }}
      sx={{ display: 'flex', height: '100%' }}
      data-testid="sound-segment"
    >
      {/* The gestures sit on the Sound button only. The Popper below is
          portalled, and React events bubble through portals along the React
          tree: on the outer Box, a sustained touch on the volume slider would
          start a long-press and close the popover under the finger. */}
      <Box
        onPointerDown={(e) => { volumeGesture.current = false; longPress.onPointerDown(e); }}
        onPointerMove={longPress.onPointerMove}
        onPointerUp={longPress.onPointerUp}
        onPointerLeave={longPress.onPointerLeave}
        onPointerCancel={longPress.onPointerCancel}
        onContextMenu={(e) => {
          e.preventDefault();
          if (volumeGesture.current) return;
          longPress.cancel();
          toggleVolume();
        }}
        onClickCapture={(e) => {
          // The synthetic click that ends a touch long-press must not mute.
          if (!volumeGesture.current) return;
          volumeGesture.current = false;
          if (e.detail === 0) return;
          e.preventDefault();
          e.stopPropagation();
        }}
        sx={{ display: 'flex', height: '100%' }}
        data-testid="sound-gesture-zone"
      >
        <ActionSegment
          title={soundSegmentTitle(settings.enabled)}
          // No tooltip while the volume popover is open, not even a refusal reason:
          // it would sit on the same spot and cover the slider.
          hideTooltip={open}
          active={settings.enabled}
          icon={settings.enabled ? <VolumeUp /> : <VolumeOff />}
          command={{ id: VIEW_SOUND_COMMAND, args: () => ({ on: !settings.enabled }), viewer }}
          buttonProps={{
            onPointerDown, 'aria-label': 'Sound', 'aria-pressed': settings.enabled,
            'aria-haspopup': 'dialog', 'aria-expanded': open, 'data-testid': 'sound-toggle',
          }}
        />
      </Box>
      <Popper
        open={open}
        anchorEl={anchorRef.current}
        placement="top"
        style={{ zIndex: DROPDOWN_Z_INDEX }}
        modifiers={[{ name: 'offset', options: { offset: [0, 8] } }]}
      >
        <Paper
          ref={popRef}
          data-testid="sound-popover"
          // A long touch on the slider must not raise the browser's menu over it;
          // it toggles nothing either (the gestures live on the button only).
          onContextMenu={(e) => e.preventDefault()}
          sx={{
            bgcolor: PANEL_SURFACE, border: `1px solid ${FIELD_BORDER}`, boxShadow: 'none',
            px: 1, py: 1.5, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, width: 56,
          }}
        >
          <Typography sx={{ fontSize: FS.label, color: INK_MID, fontVariantNumeric: 'tabular-nums' }}>{pct}%</Typography>
          <Slider
            orientation="vertical"
            size="small"
            min={0}
            max={100}
            step={1}
            value={pct}
            onChange={(_e, v) => execute(VIEW_SOUND_VOLUME_COMMAND, { value: (v as number) / 100 }, viewer)}
            sx={{ height: 110 }}
            slotProps={{ input: { 'aria-label': 'Sound volume', 'data-testid': 'sound-volume' } as Record<string, unknown> }}
          />
        </Paper>
      </Popper>
    </Box>
  );
}
