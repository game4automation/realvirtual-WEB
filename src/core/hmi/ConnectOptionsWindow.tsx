// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * ConnectOptionsWindow — floating CONNECT settings window.
 *
 * Everything that configures the gateway (as opposed to operating it) lives
 * here, so the ConnectPanel tab can stay a pure operations view:
 *   1. Connection — server URL, connect/disconnect, gateway version + self-update
 *   2. Performance level — gateway transport setting
 *   3. License — registration / activation / grace status (LicenseSection)
 *   4. Configuration profile — named snapshots of interfaces + bridges
 *   5. Historian (InfluxDB) — recording connection settings
 *   6. Diagnostics — response time, loaded only on expansion
 *
 * Gateway sections require a connection; performance and diagnostics also require reachability.
 */

import { lazy, Suspense, useState, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { RVViewer } from '../rv-viewer';
import {
  Box,
  Link,
  Typography,
  Button,
  TextField,
  Divider,
  IconButton,
  Tooltip,
  Select,
  MenuItem,
  FormControl,
  FormControlLabel,
  Switch,
  CircularProgress,
  DialogTitle,
  DialogContent,
  DialogActions,
} from '@mui/material';
import { RvDialog } from './RvDialog';
import { Save, Delete, Circle, WarningAmber } from '@mui/icons-material';
import { FloatingPanel } from './FloatingPanel';
import { ACCENT, DIVIDER, RV_SCROLL_CLASS } from './shared-sx';
import {
  subscribeConnectStore,
  getConnectSnapshot,
  disconnectFromServer,
  describeProfileBinding,
} from './connect-state';
import {
  connectToServer,
  fetchProfiles,
  saveProfile,
  deleteProfile,
  activateProfile,
  fetchActiveModel,
} from './connect-config-ops';
import type { ConnectProfileInfo } from './connect-types';
import { historianStore, fetchInfluxSettings, saveInfluxSettings, type InfluxDbSettings } from './historian-store';
import { ISA_GREEN, ISA_RED, ISA_AMBER, connectionStateColor } from './isa-colors';
import { LicenseSection } from './LicenseSection';
import { subscribeLicenseStore, getLicenseSnapshot, onGatewayLicensed } from './license-store';
import { ConnectUpdateSection } from './ConnectUpdateSection';
import { ConfirmActionDialog, type ConfirmAction } from './ConfirmActionDialog';
import { getConnectFileStatus, PUSH_MODE_PROFILE_HINT, subscribeConnectFileStatus } from './connect-file-status';

const CONNECT_OPTIONS_WINDOW = { panelId: 'connect-options' } as const;

const PerformanceSection = lazy(() => import('./connect-options-diagnostics').then(m => ({ default: m.ConnectPerformanceSection })));
const DiagnosticsSection = lazy(() => import('./connect-options-diagnostics').then(m => ({ default: m.ConnectDiagnosticsSection })));

// ── Shared section chrome ──────────────────────────────────────────────────

function SectionTitle({ children, right }: { children: string; right?: React.ReactNode }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 0.5 }}>
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.65)', textTransform: 'uppercase', letterSpacing: 0.4, flex: 1 }}>
        {children}
      </Typography>
      {right}
    </Box>
  );
}

const fieldSx = { '& .MuiInputBase-input': { fontSize: 11 }, '& .MuiInputLabel-root': { fontSize: 11 } } as const;

// ── Section 1: Connection ──────────────────────────────────────────────────

function ConnectionSection() {
  const snap = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const [urlInput, setUrlInput] = useState(snap.serverUrl);
  const isConnected = snap.state === 'connected';

  const handleConnect = useCallback(async () => {
    await connectToServer({ explicit: true, serverUrl: urlInput });
  }, [urlInput]);

  const statusLabel = snap.state === 'connected' ? 'Connected'
    : snap.state === 'connecting' ? 'Connecting...'
    : snap.state === 'error' ? 'Error'
    : 'Disconnected';
  const statusColor = connectionStateColor(snap.state) ?? 'rgba(255,255,255,0.5)';

  return (
    <Box>
      <SectionTitle>Connection</SectionTitle>
      <Box sx={{ display: 'flex', gap: 0.5, alignItems: 'center' }}>
        <TextField
          size="small"
          label="Server"
          value={urlInput}
          onChange={(e) => setUrlInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleConnect();
            }
          }}
          placeholder="http://127.0.0.1:5100"
          sx={{
            flex: 1,
            '& .MuiInputBase-input': { fontSize: 11, py: 0.75, px: 1, fontFamily: 'monospace' },
            '& .MuiInputLabel-root': { fontSize: 11 },
          }}
        />
        {isConnected ? (
          <Button
            size="small"
            variant="outlined"
            onClick={() => disconnectFromServer()}
            sx={{ fontSize: 10, textTransform: 'none', minWidth: 80, color: 'text.secondary', borderColor: 'rgba(255,255,255,0.23)' }}
          >
            Disconnect
          </Button>
        ) : (
          <Button
            size="small"
            variant="contained"
            onClick={() => void handleConnect()}
            disabled={snap.state === 'connecting'}
            sx={{ fontSize: 10, textTransform: 'none', minWidth: 80 }}
          >
            {snap.state === 'connecting' ? 'Connecting...' : 'Connect'}
          </Button>
        )}
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.75 }}>
        <Circle sx={{ fontSize: 7, color: statusColor }} />
        <Typography sx={{ fontSize: 11, fontWeight: 500, color: statusColor }}>{statusLabel}</Typography>
        <Box sx={{ flex: 1 }} />
        {isConnected && snap.serverVersion && (
          <Typography sx={{ fontSize: 10, color: 'text.secondary', fontFamily: 'monospace' }}>
            v{snap.serverVersion}
            {snap.serverBuild && ` · build ${snap.serverBuild}`}
            {snap.serverBuildDate && ` · ${snap.serverBuildDate}`}
          </Typography>
        )}
      </Box>
      {/* The update surface sits exactly where version and build already are. It shows nothing at
          rest, nothing on gateways that do not know the feature, and nothing when an update is
          structurally impossible (plan-343 section 3). */}
      {isConnected && <ConnectUpdateSection />}
      {snap.state === 'error' && snap.errorMessage && (
        <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.5, mt: 0.5 }}>
          <WarningAmber sx={{ fontSize: 13, color: ISA_AMBER, mt: 0.1, flexShrink: 0 }} />
          <Typography sx={{ fontSize: 10, color: 'text.secondary', lineHeight: 1.5 }}>{snap.errorMessage}</Typography>
        </Box>
      )}
    </Box>
  );
}

// ── Section 3: Configuration profile (plan-258) ────────────────────────────
//
// A profile is a named snapshot of the whole signal configuration (interfaces +
// bridges), optionally bound to a GLB model. A model-bound profile activates
// automatically when its model becomes active (upload or startup) — "the model
// always runs with its profile". Switching is lossless: the gateway writes the
// live set back into the previous profile first.

/**
 * Normalized comparison key for a `documents[].connectRef` / `profile.connectRef` path.
 *
 * The same rule CONNECT applies server-side (`ProjectManifest.NormalizeModelPath` plus an
 * OrdinalIgnoreCase lookup): separators unified, a leading `./` dropped, case folded. A
 * preselection that disagreed with the gateway about whether `Connect/Line1.connect.json` and
 * `connect/line1.connect.json` are one file would silently show "not among the profiles" for a
 * profile that is right there.
 */
function refKey(ref: string | null | undefined): string {
  return typeof ref === 'string'
    ? ref.trim().replace(/\\/g, '/').replace(/^\.?\//, '').toLowerCase()
    : '';
}

function ProfileSection({
  onSwitched,
  initialProfile,
}: {
  onSwitched: () => void;
  initialProfile?: string | null;
}) {
  const [profiles, setProfiles] = useState<ConnectProfileInfo[]>([]);
  const [active, setActive] = useState<string | null>(null);
  const [supported, setSupported] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);

  const reload = useCallback(async () => {
    try {
      const r = await fetchProfiles();
      setProfiles(r.profiles);
      setActive(r.active);
      setSupported(true);
    } catch {
      setSupported(false); // older gateway
    }
  }, []);

  useEffect(() => { void reload(); }, [reload]);

  const handleActivate = useCallback(async (name: string) => {
    if (!name || name === active) return;
    setBusy(true);
    setError(null);
    try {
      await activateProfile(name);
      await reload();
      onSwitched(); // bridges etc. changed with the swapped config
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to activate profile.');
    } finally {
      setBusy(false);
    }
  }, [active, reload, onSwitched]);

  const handleDelete = useCallback(() => {
    if (!active) return;
    setConfirmAction({
      title: `Delete profile '${active}'?`,
      message: 'Removes the saved configuration snapshot. The current live configuration keeps running.',
      confirmLabel: 'Delete profile',
      onConfirm: async () => {
        try {
          await deleteProfile(active);
          await reload();
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Failed to delete profile.');
        }
      },
    });
  }, [active, reload]);

  /**
   * The profile the caller preselected, resolved against the loaded list:
   * `undefined` = nothing was preselected, `null` = preselected but this
   * gateway has no profile from that file (a project copied to a machine whose
   * CONNECT never read it), otherwise the profile itself.
   */
  const preselected = useMemo(() => {
    const wanted = refKey(initialProfile);
    if (!wanted) return undefined;
    return profiles.find(p => refKey(p.connectRef) === wanted) ?? null;
  }, [initialProfile, profiles]);

  if (!supported) return null;

  return (
    <Box>
      <SectionTitle>Configuration profile</SectionTitle>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
        <FormControl size="small" variant="standard" sx={{ flex: 1, minWidth: 0 }}>
          <Select
            displayEmpty
            value={active ?? ''}
            disabled={busy}
            onChange={(e) => void handleActivate(e.target.value)}
            sx={{ fontSize: 11 }}
            inputProps={{ 'aria-label': 'Active configuration profile' }}
            renderValue={(v) => {
              if (!v) return <em style={{ opacity: 0.7 }}>unsaved live configuration</em>;
              const p = profiles.find(x => x.name === v);
              // plan-718: prefer the manifest binding (documents / connectRef) and fall back to the
              // deprecated model name, so both gateway generations render something meaningful.
              const binding = p ? describeProfileBinding(p) : null;
              return binding ? `${v} · ${binding}` : v;
            }}
          >
            {profiles.length === 0 && (
              <MenuItem value="" disabled sx={{ fontSize: 12 }}>No profiles yet — save one first</MenuItem>
            )}
            {profiles.map((p) => (
              <MenuItem key={p.name} value={p.name} sx={{ fontSize: 12 }}>
                {p.name}
                <Typography component="span" sx={{ fontSize: 10, color: 'rgba(255,255,255,0.6)', ml: 0.75 }}>
                  {p.interfaceCount} interface{p.interfaceCount === 1 ? '' : 's'}
                  {describeProfileBinding(p) ? ` · ${describeProfileBinding(p)}` : ''}
                </Typography>
              </MenuItem>
            ))}
          </Select>
        </FormControl>
        {busy && <CircularProgress size={12} />}
        <Tooltip title="Save current configuration as profile (optionally bound to a model)">
          <Button size="small" startIcon={<Save sx={{ fontSize: 12 }} />} onClick={() => setSaveOpen(true)} sx={{ fontSize: 11, textTransform: 'none', minWidth: 0 }}>
            Save
          </Button>
        </Tooltip>
        {active && (
          <Tooltip title={`Delete profile '${active}'`}>
            <IconButton size="small" aria-label={`Delete profile '${active}'`} onClick={handleDelete} sx={{ p: 0.25, color: 'rgba(255,255,255,0.5)', '&:hover': { color: ISA_RED } }}>
              <Delete sx={{ fontSize: 13 }} />
            </IconButton>
          </Tooltip>
        )}
      </Box>
      {/* The preselection of plan-446 F4: the window was opened FROM a project
          configuration file, so it says what that file is here and offers the
          switch — it never performs one. Activating on open would make a
          navigation verb write to the gateway, and a profile switch restarts
          workers. */}
      {preselected !== undefined && (
        <Box data-testid="profile-preselection" sx={{ mt: 0.75 }}>
          {preselected === null ? (
            <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.6)', lineHeight: 1.5 }}>
              The project references <code>{initialProfile}</code>, but this gateway has no profile
              from that file.
            </Typography>
          ) : (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
              <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.75)', flex: 1, minWidth: 0 }}>
                From the project: <strong>{preselected.name}</strong>
                {preselected.name === active ? ' · active' : ''}
              </Typography>
              {preselected.name !== active && (
                <Button
                  size="small"
                  disabled={busy}
                  onClick={() => void handleActivate(preselected.name)}
                  sx={{ fontSize: 10, textTransform: 'none', minWidth: 0 }}
                >
                  Activate
                </Button>
              )}
            </Box>
          )}
        </Box>
      )}
      <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.6)', mt: 0.75, lineHeight: 1.5 }}>
        A profile is a named snapshot of all interfaces and bridges (including per-signal
        historian recording). A model-bound profile activates automatically with its model.
      </Typography>
      {error && <Typography sx={{ fontSize: 11, color: ISA_RED, mt: 0.5 }}>{error}</Typography>}

      <ConfirmActionDialog action={confirmAction} onClose={() => setConfirmAction(null)} />
      {saveOpen && (
        <SaveProfileDialog
          open
          initialName={active ?? ''}
          initialModel={profiles.find(p => p.name === active)?.model ?? ''}
          onClose={() => setSaveOpen(false)}
          onSaved={() => { setSaveOpen(false); void reload(); }}
        />
      )}
    </Box>
  );
}

/** Save the current live config as a named profile, optionally bound to a GLB model name. */
function SaveProfileDialog({
  open,
  initialName,
  initialModel,
  onClose,
  onSaved,
}: {
  open: boolean;
  initialName: string;
  initialModel: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(initialName);
  const [model, setModel] = useState(initialModel);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Prefill the model binding with the gateway's active model when nothing is set yet.
  useEffect(() => {
    if (initialModel) return;
    void fetchActiveModel().then((m) => {
      if (m) setModel((prev) => prev || m.replace(/^models\//, ''));
    }).catch(() => { /* no model uploaded yet */ });
  }, [initialModel]);

  const handleSave = useCallback(async () => {
    const n = name.trim();
    if (!n) return;
    setSaving(true);
    setError(null);
    try {
      await saveProfile(n, model.trim() || undefined);
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save profile.');
    } finally {
      setSaving(false);
    }
  }, [name, model, onSaved]);

  return (
    <RvDialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ fontSize: 14 }}>Save Configuration Profile</DialogTitle>
      <DialogContent sx={{ pt: 1 }}>
        <Typography sx={{ fontSize: 11, color: 'rgba(255,255,255,0.65)', mb: 1.5 }}>
          Snapshots the current interfaces and bridges under a name. With a model binding, the
          profile activates automatically whenever that model becomes active — the model always
          runs with its profile.
        </Typography>
        {error && <Typography sx={{ fontSize: 11, color: ISA_RED, mb: 1 }}>{error}</Typography>}
        <TextField
          fullWidth size="small" label="Profile name" value={name}
          onChange={(e) => setName(e.target.value)}
          sx={{ mb: 1.5, mt: 0.5 }}
        />
        <TextField
          fullWidth size="small" label="Bound model (GLB name, optional)" value={model}
          onChange={(e) => setModel(e.target.value)}
          placeholder="e.g. CellA or CellA.glb"
          helperText="Leave empty for a manual-only profile"
          FormHelperTextProps={{ sx: { fontSize: 9 } }}
        />
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} sx={{ textTransform: 'none' }}>Cancel</Button>
        <Button variant="contained" disabled={!name.trim() || saving} onClick={() => void handleSave()} sx={{ textTransform: 'none' }}>
          {saving ? 'Saving…' : 'Save Profile'}
        </Button>
      </DialogActions>
    </RvDialog>
  );
}

// ── Section 4: Historian (InfluxDB) ────────────────────────────────────────

/**
 * Historian (InfluxDB) connection settings. The token is write-only: CONNECT
 * never returns it (`tokenConfigured` flag instead), and saving with an empty
 * token keeps the stored one.
 */
function HistorianSettingsSection() {
  const historian = useSyncExternalStore(historianStore.subscribe, historianStore.getSnapshot, historianStore.getSnapshot);
  const [settings, setSettings] = useState<InfluxDbSettings | null>(null);
  const [token, setToken] = useState('');
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchInfluxSettings()
      .then((loaded) => { if (!cancelled) setSettings(loaded); })
      .catch((err) => { if (!cancelled) setLoadError(err instanceof Error ? err.message : String(err)); });
    return () => { cancelled = true; };
  }, []);

  const patch = (partial: Partial<InfluxDbSettings>) => {
    setSettings((prev) => (prev ? { ...prev, ...partial } : prev));
    setDirty(true);
  };

  const handleSave = async () => {
    if (!settings) return;
    setBusy(true);
    setLoadError(null);
    try {
      await saveInfluxSettings({
        enabled: settings.enabled, url: settings.url, org: settings.org,
        project: settings.project, token,
      });
      setToken('');
      setDirty(false);
      setSettings(await fetchInfluxSettings());
      void historianStore.refreshStatus();
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Status truth from /history/status: unambiguous per design principle 3 —
  // color + label, never color alone.
  const status = historian.status;
  const statusColor = !settings?.enabled ? 'rgba(255,255,255,0.4)'
    : status?.connected ? ISA_GREEN
    : status?.authError ? ISA_RED : ISA_AMBER;
  const statusLabel = !settings?.enabled ? 'Recording disabled'
    : status?.connected ? `Recording to ${status.bucket ?? 'InfluxDB'}`
    : status?.authError ? 'Auth error — check token'
    : status?.disabledReason ?? 'Not connected';

  return (
    <Box>
      <SectionTitle
        right={(
          <>
            <Circle sx={{ fontSize: 8, color: statusColor }} />
            <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.7)' }}>{statusLabel}</Typography>
          </>
        )}
      >
        Historian (InfluxDB)
      </SectionTitle>
      <FormControlLabel
        control={(
          <Switch
            size="small"
            checked={settings?.enabled === true}
            disabled={!settings || busy}
            onChange={(e) => patch({ enabled: e.target.checked })}
          />
        )}
        label="Record flagged signals to InfluxDB"
        slotProps={{ typography: { sx: { fontSize: 11, color: 'rgba(255,255,255,0.8)' } } }}
        sx={{ ml: -0.5, mb: 0.25 }}
      />
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
        <TextField
          variant="standard" size="small" label="InfluxDB URL" sx={fieldSx}
          value={settings?.url ?? ''} disabled={!settings || busy}
          onChange={(e) => patch({ url: e.target.value })}
        />
        <Box sx={{ display: 'flex', gap: 1 }}>
          <TextField
            variant="standard" size="small" label="Org" sx={{ ...fieldSx, flex: 1 }}
            value={settings?.org ?? ''} disabled={!settings || busy}
            onChange={(e) => patch({ org: e.target.value })}
          />
          <TextField
            variant="standard" size="small" label="Project" sx={{ ...fieldSx, flex: 1 }}
            value={settings?.project ?? ''} disabled={!settings || busy}
            onChange={(e) => patch({ project: e.target.value })}
            helperText={settings?.project ? `Buckets: ${settings.project.toLowerCase()}_raw / _1m / _1h` : 'Empty = Diagnosis project or "default"'}
            slotProps={{ formHelperText: { sx: { fontSize: 9, mt: 0.25 } } }}
          />
        </Box>
        <TextField
          variant="standard" size="small" type="password" label="Token" sx={fieldSx}
          value={token} disabled={!settings || busy}
          placeholder={settings?.tokenConfigured ? 'Configured — leave empty to keep' : 'Paste write+read token'}
          onChange={(e) => { setToken(e.target.value); setDirty(true); }}
          slotProps={{ htmlInput: { 'aria-label': 'InfluxDB token (write-only, never displayed)', autoComplete: 'new-password' } }}
        />
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mt: 0.75 }}>
        {loadError && <Typography sx={{ fontSize: 10, color: ISA_RED, flex: 1, minWidth: 0 }}>{loadError}</Typography>}
        {!loadError && <Box sx={{ flex: 1 }} />}
        {busy && <CircularProgress size={12} />}
        <Button
          size="small" onClick={() => void handleSave()} disabled={!settings || busy || !dirty}
          sx={{ fontSize: 11, textTransform: 'none', minWidth: 0 }}
        >
          Save
        </Button>
      </Box>
    </Box>
  );
}

// ── Third-party notices ────────────────────────────────────────────────────

/**
 * "Open-source licenses" of the connected gateway (plan-544 F7): CONNECT serves its embedded
 * THIRD-PARTY-NOTICES.txt on GET /third-party-notices.
 */
export function ConnectLicensesLink({ serverUrl }: { serverUrl: string }) {
  const href = `${serverUrl.replace(/\/+$/, '')}/third-party-notices`;
  return (
    <Link
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      underline="hover"
      title="Third-party software notices of this CONNECT gateway"
      data-testid="connect-open-source-licenses"
      sx={{ fontSize: 10, color: 'rgba(255,255,255,0.55)', '&:hover': { color: 'rgba(255,255,255,0.8)' } }}
    >
      Open-source licenses ↗
    </Link>
  );
}

// ── Window ─────────────────────────────────────────────────────────────────

export type ConnectOptionsSection = 'connection' | 'performance' | 'profile' | 'response-time' | 'license';

export interface ConnectOptionsWindowProps {
  open: boolean;
  section?: ConnectOptionsSection;
  /** Increment even when opening the same section of an already open window. */
  openRequest?: number;
  activate?: boolean;
  returnFocus?: HTMLElement | null;
  viewer?: RVViewer;
  onClose: () => void;
  /** Bridges etc. changed with a swapped profile — panel reloads them. */
  onProfileSwitched: () => void;
  /**
   * A project-relative `*.connect.json` path to preselect (plan-446 F4) — the value of a
   * `documents[].connectRef`, NOT a profile name: the manifest binds documents to files, and which
   * profile a file became is the gateway's answer to give.
   *
   * Preselecting SHOWS, it does not switch. The window names the profile that file holds and offers
   * an explicit Activate; opening a settings window must never restart a gateway's workers as a
   * side effect. Absent/null (the default) leaves the section exactly as it was before this plan.
   */
  initialProfile?: string | null;
}

export function ConnectOptionsWindow({
  open,
  onClose,
  onProfileSwitched,
  initialProfile = null,
  section = 'connection',
  openRequest = 0,
  activate = false,
  returnFocus,
  viewer,
}: ConnectOptionsWindowProps) {
  const snap = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const isConnected = snap.state === 'connected';
  const reachable = isConnected && !snap.gatewayUnreachable;
  const connectionRef = useRef<HTMLDivElement>(null);
  const profileRef = useRef<HTMLDivElement>(null);
  const licenseRef = useRef<HTMLDivElement>(null);
  const license = useSyncExternalStore(subscribeLicenseStore, getLicenseSnapshot);
  const handledRegistrationRequest = useRef<number | undefined>(undefined);
  const handledActivationRequest = useRef<number | undefined>(undefined);
  const onActivationRequestHandled = useCallback((request: number) => {
    handledActivationRequest.current = request;
  }, []);
  const activationRequest = open && section === 'license' && activate && handledActivationRequest.current !== openRequest
    ? openRequest : undefined;
  const onRegistrationRequestHandled = useCallback((request: number) => {
    handledRegistrationRequest.current = request;
  }, []);
  const registrationRequest = open && section === 'license' && handledRegistrationRequest.current !== openRequest
    ? openRequest : undefined;
  const focusedRequest = useRef<number | undefined>(undefined);
  const licenseReady = section === 'license' && !!license.status;
  const licenseAllowed = section === 'license' ? license.status?.gatewayAllowed : undefined;
  const triggerRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open) triggerRef.current = returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
  }, [open, openRequest, returnFocus]);
  useEffect(() => {
    if (!open) return;
    return () => {
      focusedRequest.current = undefined;
      handledRegistrationRequest.current = undefined;
      if (triggerRef.current?.isConnected) triggerRef.current.focus({ preventScroll: true });
    };
  }, [open]);
  useLayoutEffect(() => {
    if (!open || focusedRequest.current === openRequest) return;
    const target = section === 'connection' ? connectionRef.current : section === 'profile' ? profileRef.current
      : section === 'license' ? licenseRef.current : null;
    if (!target) return;
    focusedRequest.current = openRequest;
    target?.scrollIntoView({ block: 'nearest' });
    // The inline card may already have handled this request in its layout effect.
    if (!target.contains(document.activeElement)) target.focus({ preventScroll: true });
  }, [open, section, openRequest, reachable, licenseReady, licenseAllowed]);
  // Keep license settings available when registration prevents the gateway from reaching 'connected'.
  const licenseBlocked = !isConnected && license.status?.gatewayAllowed === false;
  useEffect(() => onGatewayLicensed(() => {
    if (getConnectSnapshot().state === 'error') void connectToServer();
  }), []);
  const pushMode = useSyncExternalStore(subscribeConnectFileStatus, getConnectFileStatus).pushMode;

  return (
    <FloatingPanel
      open={open}
      onClose={onClose}
      // X/Escape = `ui.panel.close {panelId:'connect-options'}` while ConnectPanel registers it (plan-2578 P4).
      registeredWindow={CONNECT_OPTIONS_WINDOW}
      title="CONNECT Settings"
      panelId="connect-options"
      preferBesideSidebar
      minWidth={340}
      defaultWidth={400}
      defaultHeight={560}
    >
      <Box className={RV_SCROLL_CLASS} sx={{ flex: 1, minHeight: 0, overflow: 'auto', p: 1.5, display: 'flex', flexDirection: 'column', gap: 1 }}>
        <Box ref={connectionRef} role="region" aria-label="Connection" tabIndex={-1} sx={{ '&:focus-visible': { outline: `2px solid ${ACCENT}` } }}>
          <ConnectionSection />
        </Box>
        {open && reachable && <Suspense fallback={null}>
          <Divider sx={{ borderColor: DIVIDER }} />
          <PerformanceSection section={section} openRequest={openRequest} viewer={viewer} />
        </Suspense>}
        <Divider sx={{ borderColor: 'rgba(255,255,255,0.08)' }} />
        {isConnected ? (
          <>
            <Box ref={licenseRef} role="region" aria-label="License" tabIndex={-1}>
              <SectionTitle>License</SectionTitle>
              {/* LicenseSection carries status, grace detail and the activation dialog. */}
              <LicenseSection serverUrl={snap.serverUrl} registrationRequest={registrationRequest} onRegistrationRequestHandled={onRegistrationRequestHandled} activationRequest={activationRequest} onActivationRequestHandled={onActivationRequestHandled} />
            </Box>
            <Divider sx={{ borderColor: 'rgba(255,255,255,0.08)' }} />
            {/* plan-2284: no profiles in push mode (a second truth). */}
            <Box ref={profileRef} role="region" aria-label="Configuration profile" tabIndex={-1} sx={{ '&:focus-visible': { outline: `2px solid ${ACCENT}` } }}>
            {pushMode ? (
              <Box data-testid="connect-options-profiles-push-mode">
                <SectionTitle>Configuration Profiles</SectionTitle>
                <Typography sx={{ fontSize: 11, color: 'rgba(255,255,255,0.55)', lineHeight: 1.5 }}>
                  {PUSH_MODE_PROFILE_HINT}
                </Typography>
              </Box>
            ) : (
              <ProfileSection onSwitched={onProfileSwitched} initialProfile={initialProfile} />
            )}
            </Box>
            <Divider sx={{ borderColor: 'rgba(255,255,255,0.08)' }} />
            <HistorianSettingsSection />
            {open && reachable && <Suspense fallback={null}>
              <Divider sx={{ borderColor: DIVIDER }} />
              <DiagnosticsSection section={section} openRequest={openRequest} viewer={viewer} />
            </Suspense>}
            <Divider sx={{ borderColor: 'rgba(255,255,255,0.08)' }} />
            <ConnectLicensesLink serverUrl={snap.serverUrl} />
          </>
        ) : licenseBlocked ? (
          <Box data-testid="connect-options-license-blocked" ref={licenseRef} role="region" aria-label="License" tabIndex={-1}>
            <SectionTitle>License</SectionTitle>
            <LicenseSection serverUrl={snap.serverUrl} registrationRequest={registrationRequest} onRegistrationRequestHandled={onRegistrationRequestHandled} activationRequest={activationRequest} onActivationRequestHandled={onActivationRequestHandled} />
          </Box>
        ) : (
          <Typography sx={{ fontSize: 11, color: 'rgba(255,255,255,0.55)', lineHeight: 1.5 }}>
            Connect to a gateway to manage its license, configuration profiles and historian.
          </Typography>
        )}
      </Box>
    </FloatingPanel>
  );
}
