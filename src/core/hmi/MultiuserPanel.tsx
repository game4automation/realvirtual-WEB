// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * MultiuserPanel — start or leave a multiuser v2 session from the activity bar (plan-789).
 *
 * Desktop: the button sits in the bottom group of the left activity bar, so the
 * popup anchors beside that bar near the bottom. Mobile: the button rides in
 * the top-right pill, so the popup anchors top-right (`placement="top"`).
 *
 * Not in a session: name + transport (same machine / in network) → Start session; this
 * tab becomes the leader. As leader: the invite link (join code in the query, room key and
 * session secret in the fragment) is copied for the followers. A follower arrives through
 * that link and sees only its status and Leave.
 *
 * "In network" (plan-2620) never asks for an address: the leader reads `multiuserLan` from its
 * own CONNECT (`/health/detail`), joins over loopback and puts the LAN relay and viewer address
 * into the link; the saved model is provided encrypted so guests need no project. A manual relay
 * address exists only as an override under "Advanced".
 */

import { useState, useCallback, useEffect, memo } from 'react';
import {
  Box,
  Typography,
  Button,
  TextField,
  Divider,
  Select,
  MenuItem,
} from '@mui/material';
import { PersonOutline, WifiOff, Wifi, Share, PlayArrow } from '@mui/icons-material';
import { FloatingPanel } from './FloatingPanel';
import { getCSSViewportSize } from './panel-anchor-store';
import { useViewer } from '../../hooks/use-viewer';
import { useMultiuser } from '../../hooks/use-multiuser';
import { loadMultiuserSettings } from './multiuser-settings-store';
import { isServedByConnectOrigin } from './connect-state';
import { isReleased } from '../rv-release-gate';
import { hostMultiuserSession, copyMultiuserShareLink } from './multiuser-actions';
import type { MultiuserPluginAPI } from '../types/plugin-types';
import type { PlayerInfo } from '../engine/rv-avatar-manager';
import { ISA_GREEN, ISA_RED } from './isa-colors';
import { MULTIUSER_WINDOW_REF, type MultiuserPlacement } from './MultiuserButton';

export { MultiuserButton } from './MultiuserButton';
import { ACTIVITY_BAR_WIDTH } from './layout-constants';
import { MONO } from './shared-sx';

// ── Styling constants ─────────────────────────────────────────────────────

const PANEL_WIDTH = 280;
const BORDER = 'rgba(255,255,255,0.07)';
const INPUT_SX = {
  '& .MuiInputBase-input': { fontSize: 12, color: 'rgba(255,255,255,0.85)', py: 0.75 },
  '& .MuiOutlinedInput-notchedOutline': { borderColor: BORDER },
  '& .MuiOutlinedInput-root': { bgcolor: 'rgba(255,255,255,0.04)' },
};
const OUTLINED_SX = {
  fontSize: 11, textTransform: 'none',
  borderColor: 'rgba(255,255,255,0.15)',
  color: 'rgba(255,255,255,0.65)',
  '&:hover': { borderColor: '#4fc3f7', color: '#4fc3f7', bgcolor: 'rgba(79,195,247,0.06)' },
} as const;

// ── Sub-components ────────────────────────────────────────────────────────

const PlayerRow = memo(function PlayerRow({ player }: { player: PlayerInfo }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.3 }}>
      <Box sx={{
        width: 8, height: 8, borderRadius: '50%',
        bgcolor: player.color,
        flexShrink: 0,
        boxShadow: `0 0 4px ${player.color}`,
      }} />
      <Typography sx={{ fontSize: 11, color: 'rgba(255,255,255,0.85)', flexGrow: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {player.name}
      </Typography>
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.35)', flexShrink: 0 }}>
        {player.xrMode !== 'none' ? player.xrMode.toUpperCase() : player.role}
      </Typography>
    </Box>
  );
});

/** The relay on the CONNECT that serves this page. */
function defaultRelayUrl(): string {
  if (typeof window === 'undefined') return '';
  return `${window.location.protocol === 'https:' ? 'wss' : 'ws'}://${window.location.host}/multiuser`;
}

/**
 * Transport choices, without an address field. plan-2619 adds one more entry here,
 * `{ id: 'public', label: 'Public (realvirtual relay)' }`, with its fixed URL from rv-mu-defaults.
 */
type PanelTransport = 'same-machine' | 'network';
const TRANSPORT_OPTIONS: readonly { id: PanelTransport; label: string }[] = [
  { id: 'same-machine', label: 'Same machine (browser tabs)' },
  { id: 'network', label: 'In network (CONNECT)' },
];
const MULTIUSER_LAN_GATE = 'multiuser.lan';
const NO_SHELL_HINT = 'No built viewer on the network port (dev server run) - guests need a built viewer (LocalBuild/embedded).';
const LAN_OFF_HINT = "In CONNECT, switch on 'Allow multiuser in network'.";

interface LanState { status: 'idle' | 'loading' | 'ready' | 'unavailable'; connectOrigin: string; info?: import('../multiuser/rv-mu-model-share').MultiuserLanInfo }

/** Read `multiuserLan` from this tab's CONNECT whenever "In network" is selected. */
function useLanInfo(active: boolean): LanState {
  const [state, setState] = useState<LanState>({ status: 'idle', connectOrigin: '' });
  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    let live = true;
    void (async () => {
      const share = await import('../multiuser/rv-mu-model-share');
      const connectOrigin = share.leaderConnectOrigin(window.location.origin, isServedByConnectOrigin());
      if (live) setState({ status: 'loading', connectOrigin });
      const info = await share.fetchMultiuserLan(connectOrigin);
      if (live) setState(info ? { status: 'ready', connectOrigin, info } : { status: 'unavailable', connectOrigin });
    })().catch(() => { if (live) setState({ status: 'unavailable', connectOrigin: '' }); });
    return () => { live = false; };
  }, [active]);
  return state;
}

const HINT_SX = { fontSize: 10, color: 'rgba(255,255,255,0.45)' } as const;

// ── Panel ─────────────────────────────────────────────────────────────────

interface MultiuserPanelProps {
  /** Unused since the window is registered (its X is `ui.panel.close`); kept for callers. */
  onClose?: () => void;
  /** Where the opening button lives: 'right' = left activity bar (desktop), 'top' = top-right pill (mobile). */
  placement?: MultiuserPlacement;
}

export function MultiuserPanel({ placement = 'right' }: MultiuserPanelProps) {
  const viewer = useViewer();
  const mu = useMultiuser();

  const [localName, setLocalName] = useState(() => loadMultiuserSettings().displayName || 'Browser');
  const [transport, setTransport] = useState<PanelTransport>(
    () => loadMultiuserSettings().transport === 'connect' ? 'network' : 'same-machine');
  // Advanced only: a manual relay address overrides the automatic one; empty = automatic.
  const [advanced, setAdvanced] = useState(false);
  const [relayOverride, setRelayOverride] = useState('');
  // Only asked when CONNECT reports several guest addresses (LAN, VPN …); the last choice is kept.
  const [lanAddress, setLanAddress] = useState(() => loadMultiuserSettings().lanAddress);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState('');
  const lanGate = isReleased(MULTIUSER_LAN_GATE);
  const lan = useLanInfo(transport === 'network');
  const lanReady = lanGate && lan.status === 'ready' && !!lan.info?.enabled && !!lan.info.wsUrl;

  /** Saved document GLB for the guests, or a sentence why not (unsaved, placements, too large). */
  const savedModelBytes = useCallback(async (): Promise<ArrayBuffer | string> => {
    const [{ prepareShareBytes }, { viewerShareBytesDeps }, { RVMU_MAX_PLAIN }] = await Promise.all([
      import('../share/rv-share-bytes'), import('../share/rv-share-source'), import('../multiuser/rv-mu-blob'),
    ]);
    const prepared = await prepareShareBytes(viewerShareBytesDeps(viewer), RVMU_MAX_PLAIN, true);
    if (prepared.status === 'ready') return prepared.bytes;
    if (prepared.status === 'blocked') return prepared.message;
    if (prepared.status === 'needs-save') return 'Save the document before sharing it in the network.';
    return 'Cancelled.';
  }, [viewer]);

  const handleStart = useCallback(async () => {
    setNotice('');
    await viewer.features?.ensure('multiuser', 'command:multiuser.panel').catch(() => {});
    const plugin = viewer.getPlugin<MultiuserPluginAPI>('multiuser');
    if (!plugin) return;
    const addresses = lan.info?.addresses ?? [];
    const chosenAddress = addresses.some(a => a.address === lanAddress) ? lanAddress : addresses[0]?.address ?? '';
    const settings = { ...loadMultiuserSettings(), displayName: localName, lanAddress: chosenAddress,
      transport: transport === 'network' ? 'connect' as const : 'same-machine' as const };
    if (transport === 'same-machine') { await hostMultiuserSession(plugin, settings, 'same-machine', ''); return; }
    const override = relayOverride.trim();
    const bytes = lanGate ? await savedModelBytes() : undefined;
    if (typeof bytes === 'string') { setNotice(bytes); return; }
    if (lanReady && !override) {
      const { leaderRelayUrl, lanUrlsFor } = await import('../multiuser/rv-mu-model-share');
      const urls = lanUrlsFor(lan.info!, chosenAddress || undefined);
      // Leader joins over loopback; the link carries the LAN relay and viewer (plan-2620).
      await hostMultiuserSession(plugin, settings, 'connect', leaderRelayUrl(lan.connectOrigin), {
        bytes: bytes!, connectOrigin: lan.connectOrigin, wsUrl: urls.wsUrl, viewerUrl: urls.viewerUrl,
        shellAvailable: lan.info!.shellAvailable,
      });
      return;
    }
    // Without the LAN switch (or its gate) the session runs on this page's CONNECT as before.
    const relay = override || defaultRelayUrl();
    await hostMultiuserSession(plugin, settings, 'connect', relay, bytes ? {
      bytes, wsUrl: relay, viewerUrl: lan.info?.viewerUrl || '',
      shellAvailable: relay.startsWith('wss:') || (lan.info?.shellAvailable ?? false),
    } : undefined);
  }, [viewer, localName, transport, relayOverride, lanGate, lanReady, lan, lanAddress, savedModelBytes]);

  const handleReshare = useCallback(async () => {
    setNotice('');
    const plugin = viewer.getPlugin<MultiuserPluginAPI>('multiuser');
    const bytes = await savedModelBytes();
    if (typeof bytes === 'string') { setNotice(bytes); return; }
    try { await plugin?.reshareModel?.(bytes); }
    catch (error) { setNotice(error instanceof Error ? error.message : 'The model could not be provided.'); }
  }, [viewer, savedModelBytes]);

  const handleReload = useCallback(() => {
    void viewer.getPlugin<MultiuserPluginAPI>('multiuser')?.reloadGuestModel?.();
  }, [viewer]);

  const handleLeave = useCallback(() => {
    viewer.getPlugin<MultiuserPluginAPI>('multiuser')?.leaveSession();
  }, [viewer]);

  const invite = mu.invite;
  const serverUrl = mu.serverUrl;

  const copyInvite = useCallback(async () => {
    if (!invite) return;
    if (invite.lan?.wsUrl.startsWith('ws:') && !invite.lan.viewerUrl) {
      setNotice('CONNECT has not provided a network viewer URL.'); return;
    }
    // Loaded on demand: the link builder is session code, not startup code.
    const { multiuserInviteUrl } = await import('../multiuser/rv-mu-model-share');
    const url = multiuserInviteUrl(window.location.href, serverUrl, invite);
    if (!await copyMultiuserShareLink(url)) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [invite, serverUrl]);

  const inSession = mu.connected || mu.sessionActive;
  const isLeader = mu.localRole === 'leader';
  const players: PlayerInfo[] = mu.players;
  const lanInvite = isLeader ? invite?.lan : undefined;
  const canStart = !!localName.trim() && (transport === 'same-machine' || lanReady || !!relayOverride.trim()
    || (!lanGate && !!defaultRelayUrl()));
  const lanHint = transport !== 'network' || !lanGate ? ''
    : lan.status === 'loading' || lan.status === 'idle' ? 'Checking CONNECT…'
      : lan.status === 'unavailable' ? 'CONNECT is not reachable from this page.'
        : !lan.info?.enabled ? LAN_OFF_HINT
          : !lan.info.shellAvailable ? NO_SHELL_HINT
            : 'Guests join through the invite link (no key, no project needed).';

  return (
    <FloatingPanel
      open
      registeredWindow={MULTIUSER_WINDOW_REF}
      panelId="multiuser"
      title="Multiuser"
      role="dialog"
      aria-label="Multiuser"
      fixedWidth={PANEL_WIDTH}
      autoHeight
      resizable={false}
      anchorToClick={false}
      defaultPosition={placement === 'top'
        ? { x: Math.max(8, getCSSViewportSize().w - PANEL_WIDTH - 8), y: 44 }
        : { x: ACTIVITY_BAR_WIDTH + 6, y: Math.max(8, getCSSViewportSize().h - 360) }}
      edgeInsets={placement === 'top' ? undefined : { left: ACTIVITY_BAR_WIDTH + 6 }}
      toolbar={mu.connected
        ? <Wifi aria-label="Connected" sx={{ fontSize: 14, color: ISA_GREEN }} />
        : <WifiOff aria-label="Not connected" sx={{ fontSize: 14, color: 'rgba(255,255,255,0.35)' }} />}
    >
    <Box sx={{ p: 1.25 }}>

      {/* ── Start form (no session) ── */}
      {!inSession && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
          <TextField
            fullWidth size="small"
            placeholder="Your Name"
            value={localName}
            onChange={(e) => setLocalName(e.target.value)}
            sx={INPUT_SX}
          />
          <Select
            size="small" fullWidth
            value={transport}
            onChange={(e) => setTransport(TRANSPORT_OPTIONS.find(o => o.id === e.target.value)?.id ?? 'same-machine')}
            sx={{ fontSize: 12, color: 'rgba(255,255,255,0.85)', '& .MuiOutlinedInput-notchedOutline': { borderColor: BORDER } }}
          >
            {TRANSPORT_OPTIONS.map(option => (
              <MenuItem key={option.id} value={option.id} sx={{ fontSize: 12 }}>{option.label}</MenuItem>
            ))}
          </Select>
          {lanHint && <Typography data-testid="mu-lan-hint" sx={HINT_SX}>{lanHint}</Typography>}
          {transport === 'network' && lanReady && (lan.info?.addresses?.length ?? 0) > 1 && (
            <Box>
              <Typography sx={HINT_SX}>Guests reach me via</Typography>
              <Select
                size="small" fullWidth
                value={lan.info!.addresses!.some(a => a.address === lanAddress) ? lanAddress : lan.info!.addresses![0].address}
                onChange={(e) => setLanAddress(String(e.target.value))}
                sx={{ fontSize: 12, color: 'rgba(255,255,255,0.85)', '& .MuiOutlinedInput-notchedOutline': { borderColor: BORDER } }}
              >
                {lan.info!.addresses!.map(a => (
                  <MenuItem key={a.address} value={a.address} sx={{ fontSize: 12 }}>
                    {a.address} ({a.kind === 'lan' ? 'local network' : a.kind === 'vpn' ? 'VPN' : 'other'})
                  </MenuItem>
                ))}
              </Select>
            </Box>
          )}
          {transport === 'network' && (
            <>
              <Button size="small" onClick={() => setAdvanced(a => !a)} sx={{ ...OUTLINED_SX, border: 'none', justifyContent: 'flex-start', px: 0 }}>
                {advanced ? 'Advanced ▾' : 'Advanced ▸'}
              </Button>
              {advanced && (
                <TextField
                  fullWidth size="small"
                  placeholder="Relay override, e.g. wss://host:5100/multiuser"
                  value={relayOverride}
                  onChange={(e) => setRelayOverride(e.target.value)}
                  sx={INPUT_SX}
                />
              )}
            </>
          )}
          <Button
            fullWidth variant="contained" size="small"
            onClick={() => { void handleStart(); }}
            disabled={mu.status === 'connecting' || !canStart}
            startIcon={<PlayArrow sx={{ fontSize: 14 }} />}
            sx={{
              fontSize: 12, textTransform: 'none', mt: 0.25, py: 0.75,
              bgcolor: '#1565c0', '&:hover': { bgcolor: '#1976d2' },
              '&.Mui-disabled': { bgcolor: 'rgba(21,101,192,0.3)', color: 'rgba(255,255,255,0.3)' },
            }}
          >
            {mu.status === 'connecting' ? 'Connecting…' : 'Start session'}
          </Button>
          <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.35)', textAlign: 'center' }}>
            Others join through the invite link you get after starting.
          </Typography>
        </Box>
      )}

      {/* ── In a session ── */}
      {inSession && (
        <Box>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.3 }}>
            {/* plan-2620 P3: own presence colour (host: selection blue), the same the others see. */}
            <PersonOutline sx={{ fontSize: 12, color: mu.localColor ?? '#2196F3' }} />
            <Typography sx={{ fontSize: 11, color: mu.localColor ?? '#2196F3', flexGrow: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {mu.localName} (You)
            </Typography>
            <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.35)', flexShrink: 0 }}>
              {mu.localRole}
            </Typography>
          </Box>

          {players.map((p) => (
            <PlayerRow key={p.id} player={p} />
          ))}

          {players.length === 0 && (
            <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.25)', py: 0.5, textAlign: 'center' }}>
              No other players connected
            </Typography>
          )}

          <Divider sx={{ borderColor: BORDER, my: 0.75 }} />

          {lanInvite && (
            <Box data-testid="mu-lan-invite" sx={{ mb: 0.5 }}>
              <Typography sx={HINT_SX}>In network · relay {lanInvite.wsUrl}</Typography>
              <Typography sx={HINT_SX}>
                Model shared encrypted · sha256:{lanInvite.revision.slice(0, 8)}… · {(lanInvite.byteLength / 1048576).toFixed(1)} MB
              </Typography>
              {!lanInvite.shellAvailable && <Typography sx={{ ...HINT_SX, color: ISA_RED }}>{NO_SHELL_HINT}</Typography>}
              <Button fullWidth variant="outlined" size="small" onClick={() => { void handleReshare(); }} sx={{ ...OUTLINED_SX, mt: 0.5 }}>
                Provide saved model again
              </Button>
            </Box>
          )}

          {isLeader && !!mu.modelTransfers?.length && (
            <Box data-testid="mu-model-progress" sx={{ mb: 0.5 }}>
              <Typography sx={HINT_SX}>Model downloads · {mu.modelTransfers.length} guests</Typography>
              {mu.modelTransfers.map((transfer, index) => (
                <Typography key={transfer.id} sx={{ ...HINT_SX, fontFamily: MONO, fontVariantNumeric: 'tabular-nums' }}>
                  Guest {index + 1} · {transfer.percent}% · {transfer.state === 'aborted' ? 'Transfer stopped. Ask the guest to retry.' : transfer.state}
                </Typography>
              ))}
            </Box>
          )}

          {isLeader && invite && (lanInvite?.shellAvailable !== false || advanced) && (
            <>
              <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.45)', mb: 0.5 }}>
                Session code <Box component="span" sx={{ fontFamily: MONO, color: 'rgba(255,255,255,0.85)', letterSpacing: '0.1em' }}>{invite.joinCode}</Box>
              </Typography>
              <Button
                fullWidth variant="outlined" size="small"
                onClick={() => { void copyInvite(); }}
                startIcon={<Share sx={{ fontSize: 12 }} />}
                sx={{ ...OUTLINED_SX, mb: 0.5 }}
              >
                {copied ? 'Link Copied!' : 'Copy invite link'}
              </Button>
            </>
          )}

          {lanInvite && !lanInvite.shellAvailable && !advanced && (
            <Button size="small" onClick={() => setAdvanced(true)} sx={{ ...OUTLINED_SX, border: 'none', mb: 0.5 }}>
              Advanced ▸ (copy the link anyway)
            </Button>
          )}

          {mu.docCheck === 'leader-model-changed' && (
            <Button fullWidth variant="contained" size="small" onClick={handleReload} sx={{ fontSize: 11, textTransform: 'none', mb: 0.5 }}>
              Reload
            </Button>
          )}

          <Button
            fullWidth variant="outlined" size="small"
            onClick={handleLeave}
            sx={{ ...OUTLINED_SX, '&:hover': { borderColor: ISA_RED, color: ISA_RED, bgcolor: 'rgba(239,83,80,0.06)' } }}
          >
            Leave session
          </Button>
        </Box>
      )}

      {notice && (
        <Typography sx={{ fontSize: 10, mt: 0.5, textAlign: 'center', color: ISA_RED }}>{notice}</Typography>
      )}

      {mu.statusMessage && (
        <Typography sx={{
          fontSize: 10, mt: 0.5, textAlign: 'center',
          color: mu.status === 'error' ? ISA_RED : 'rgba(255,255,255,0.45)',
        }}>
          {mu.statusMessage}
        </Typography>
      )}
    </Box>
    </FloatingPanel>
  );
}
