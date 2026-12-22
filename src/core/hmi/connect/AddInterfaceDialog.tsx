// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState, useCallback, useEffect } from 'react';
import { Box, Typography, Button, Checkbox, DialogTitle, DialogContent, DialogActions, CircularProgress, TextField, FormControlLabel, Collapse } from '@mui/material';
import { RvDialog } from '../RvDialog';
import { Add } from '@mui/icons-material';
import { useConnectInterfaceCreate } from '../connect-interface-create-ui';
import { nextInterfaceId, getAvailableInterfaceTypes } from '../connect-state';
import type { ConnectInterface, ConnectInterfaceTypeDef, MqttSettings } from '../connect-types';
import { ISA_RED } from '../isa-colors';
import { interfaceTypeLabel } from '../connect-panel-shared';
import { interfaceCatalogKey, pushRecentKey, readRecentKeys } from '../add-interface-catalog';
import { AddInterfaceList } from '../AddInterfaceList';
import { ACCENT, FS, INK_MID } from '../shared-sx';
import { parseDecimal } from '../rv-number-format';
import { isReleased } from '../../rv-release-gate';
import { useConfigEditHold } from './connect-panel-hooks';


// ── Add Interface Dialog ──────────────────────────────────────────────
//
// Instead of a type dropdown + form, the dialog lists every available interface
// type. The list comes from the CONNECTED GATEWAY's own `GET /interface-types`
// catalog (getAvailableInterfaceTypes) so it always matches what the running EXE
// can actually create — the static CONNECT_INTERFACE_TYPES registry is only the
// fallback for older gateways without the endpoint. Picking a row creates the
// interface immediately with minimal defaults (Enabled=false, a human-readable
// generated id) and hands the created interface to `onCreated`, which expands
// the fresh card and opens the Edit dialog for detail configuration — the Add
// flow always ends in a visible next step, never in silence.

/** Row identity in the Add-Interface list — `type` alone collides for vendor presets. */
function catalogKey(def: ConnectInterfaceTypeDef): string {
  return interfaceCatalogKey(def);
}

/**
 * Read-only interface kinds: the write question is not asked and the interface is created with
 * `allowWebToPlc: false` (contract-signals rule 1 - there is nothing the viewer could write). Staubli I/O,
 * and the Ignition Sparkplug B preset (plan-2595: CONNECT never writes a Sparkplug metric; its rebirth
 * request is broker control and independent of the write permission). Null for every other kind.
 */
function readOnlyInterfaceNote(def: ConnectInterfaceTypeDef): string | null {
  if (def.type === 'Staubli') return 'Staubli I/O is read-only.';
  if (def.preset === 'SparkplugB') return 'Sparkplug B is read-only: realvirtual only reads the metrics of the edge nodes.';
  return null;
}

export function AddInterfaceDialog({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  /** Called with the server-created interface so the parent can continue the flow (expand + Edit). */
  onCreated?: (iface: ConnectInterface) => void;
}) {
  useConfigEditHold(open);
  const creation = useConnectInterfaceCreate();
  // Keyed by type + preset: a vendor preset (plan-457 SEW) shares its worker type with the base row.
  const [creatingType, setCreatingType] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /**
   * The picked type, waiting for the write-permission answer (plan-562 F9).
   *
   * Only THIS path asks. The one-click mirror, the MQTT quick-connect and the
   * tag-table import create interfaces too, but none of them is the moment a
   * user decides what a new PLC link may do — they inherit CONNECT's default
   * (`false`) and the write-gate overlay catches them the first time a value is
   * actually dropped.
   */
  const [pending, setPending] = useState<ConnectInterfaceTypeDef | null>(null);
  /**
   * Preselected: virtual commissioning is what nearly every new interface is
   * for, and a viewer that cannot write is the very failure this plan is about.
   * The hint names the one case where it must be turned off.
   */
  const [allowWrites, setAllowWrites] = useState(true);
  const [recentKeys, setRecentKeys] = useState<string[]>([]);
  const [broker, setBroker] = useState('mqtt://localhost:1883');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [tls, setTls] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [groupFilter, setGroupFilter] = useState('');
  const [allowRebirth, setAllowRebirth] = useState(false);
  const [rebirthInterval, setRebirthInterval] = useState('30');

  useEffect(() => {
    if (open) setRecentKeys(readRecentKeys());
  }, [open]);

  const create = useCallback(async (def: ConnectInterfaceTypeDef, allowWebToPlc: boolean) => {
    if (creatingType) return;
    setCreatingType(catalogKey(def));
    setError(null);
    try {
      const sparkplug = def.preset === 'SparkplugB';
      const interval = parseDecimal(rebirthInterval);
      if (sparkplug && (!broker.trim() || /[/+#]/.test(groupFilter.trim())
        || interval === null || !Number.isInteger(interval) || interval < 5 || interval > 3600)) {
        throw new Error('Enter a broker URL, a single group filter and a rebirth interval from 5 to 3600 s.');
      }
      const id = nextInterfaceId(def.type, def.preset);
      const result = await creation.create({ interface: {
        id,
        type: def.type,
        enabled: false,
        ...def.defaults,
        ...(sparkplug ? {
          preset: 'SparkplugB',
          enabled: true,
          brokerUrl: broker.trim(),
          mqtt: { ...(def.defaults.mqtt as MqttSettings | undefined), protocolVersion: '3.1.1', username, password, useTls: tls,
            sparkplugDefaults: { groupFilter: groupFilter.trim(), allowRebirth, rebirthMinIntervalSec: interval! } },
        } : {}),
        allowWebToPlc,
      } as Omit<ConnectInterface, 'id' | 'signals'> & { id?: string } });
      if (!result?.interface) { setCreatingType(null); return; }
      const created = result.interface;
      pushRecentKey(catalogKey(def));
      setCreatingType(null);
      setPending(null);
      setAllowWrites(true);
      onClose();
      onCreated?.(created);
    } catch (err) {
      setCreatingType(null);
      setError(err instanceof Error ? err.message : 'Failed to add interface.');
    }
  }, [creatingType, onClose, onCreated, creation.create, broker, username, password, tls, groupFilter, allowRebirth, rebirthInterval]);

  const handlePick = useCallback((def: ConnectInterfaceTypeDef) => {
    if (creatingType) return;
    setError(null);
    setAllowWrites(true);
    setBroker(String(def.defaults.brokerUrl ?? 'mqtt://localhost:1883'));
    setUsername(''); setPassword(''); setTls(false); setAdvanced(false);
    setGroupFilter(''); setAllowRebirth(false); setRebirthInterval('30');
    setPending(def);
  }, [creatingType]);

  const handleBack = useCallback(() => {
    if (creatingType) return;
    setPending(null);
  }, [creatingType]);

  const handleCancel = useCallback(() => {
    setPending(null);
    setAllowWrites(true);
    setError(null);
    onClose();
  }, [onClose]);

  if (pending) {
    const creating = creatingType === catalogKey(pending);
    const readOnlyNote = readOnlyInterfaceNote(pending);
    return (
      <>{creation.dialog}<RvDialog open={open} onClose={handleCancel} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: 14 }}>
          <Add sx={{ color: 'primary.main' }} />
          Add {interfaceTypeLabel(pending)}
        </DialogTitle>
        <DialogContent sx={{ pt: 1 }}>
          {error && (
            <Typography sx={{ fontSize: 11, color: ISA_RED, mb: 1 }}>{error}</Typography>
          )}
          {pending.preset === 'SparkplugB' && <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, mb: 1 }}>
            <TextField autoFocus size="small" label="Broker URL" value={broker} onChange={e => setBroker(e.target.value)} />
            <TextField size="small" label="Username" value={username} onChange={e => setUsername(e.target.value)} />
            <TextField size="small" label="Password" type="password" value={password} onChange={e => setPassword(e.target.value)} />
            <FormControlLabel control={<Checkbox checked={tls} onChange={e => setTls(e.target.checked)} />} label="TLS" />
            <Button aria-expanded={advanced} onClick={() => setAdvanced(v => !v)} sx={{ fontSize: FS.body, textTransform: 'none' }}>Advanced</Button>
            <Collapse in={advanced}>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                <TextField size="small" label="Group filter" value={groupFilter} onChange={e => setGroupFilter(e.target.value)} helperText="Empty = all groups" />
                <FormControlLabel control={<Checkbox checked={allowRebirth} onChange={e => setAllowRebirth(e.target.checked)} />} label="Allow rebirth" />
                <Typography sx={{ fontSize: FS.label, color: INK_MID }}>Allows automatic requests for names. Otherwise each resend asks for confirmation.</Typography>
                <TextField size="small" label="Rebirth interval (s)" value={rebirthInterval} onChange={e => setRebirthInterval(e.target.value)} inputProps={{ inputMode: 'numeric' }} />
              </Box>
            </Collapse>
          </Box>}
          {readOnlyNote ? (
            <Typography sx={{ fontSize: 12 }} data-testid="add-interface-read-only">{readOnlyNote}</Typography>
          ) : <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 1 }}>
            <Checkbox
              size="small"
              checked={allowWrites}
              data-testid="add-interface-allow-writes"
              inputProps={{ 'aria-label': 'Allow realvirtual to write inputs to the PLC' }}
              onChange={(e) => setAllowWrites(e.target.checked)}
              sx={{ p: 0.25 }}
            />
            <Box sx={{ minWidth: 0 }}>
              <Typography sx={{ fontSize: 12, color: 'text.primary' }}>
                Allow realvirtual to write inputs to the PLC?
              </Typography>
              <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.65)' }}>
                Leave on for virtual commissioning. Turn off if the target is a live machine.
              </Typography>
            </Box>
          </Box>}
        </DialogContent>
        <DialogActions>
          <Button onClick={handleBack} disabled={creating} sx={{ textTransform: 'none' }}>Back</Button>
          <Button
            variant="contained"
            onClick={() => void create(pending, readOnlyNote ? false : allowWrites)}
            disabled={creating}
            sx={{ textTransform: 'none' }}
          >
            {creating ? <CircularProgress size={14} /> : pending.preset === 'SparkplugB' ? 'Add and browse' : 'Create'}
          </Button>
        </DialogActions>
      </RvDialog></>
    );
  }

  return (
    <>{creation.dialog}<RvDialog open={open} onClose={handleCancel} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: FS.title }}>
        <Add sx={{ color: ACCENT }} />
        Add interface
      </DialogTitle>
      <DialogContent sx={{ pt: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
        {open && <AddInterfaceList
          defs={getAvailableInterfaceTypes().filter(def => def.preset !== 'SparkplugB' || isReleased('connect.mqttSparkplugB'))}
          recentKeys={recentKeys}
          creatingType={creatingType}
          error={error}
          onPick={handlePick}
        />}
      </DialogContent>
      <DialogActions>
        <Button onClick={handleCancel} sx={{ textTransform: 'none' }}>Cancel</Button>
      </DialogActions>
    </RvDialog></>
  );
}
