// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState, useSyncExternalStore, useCallback, useRef, useMemo, useEffect } from 'react';
import { Box, Typography, IconButton, Button, ButtonBase, TextField, Divider, Chip, Collapse, DialogTitle, DialogContent, DialogActions, MenuItem, Menu, Select, FormControl, Switch } from '@mui/material';
import { RvDialog } from '../RvDialog';
import { Delete, Edit, ExpandMore, ExpandLess, SwapHoriz } from '@mui/icons-material';
import { useConnectInterfaceCreate } from '../connect-interface-create-ui';
import { FS, ICON_SIZE, INK_MID } from '../shared-sx';
import { MappingOptionsFields, mappingConversionLabel, mappingDraftProblem, mappingForSave } from '../connect-mapping-options';
import { getConnectBridges, subscribeConnectBridges, requestConnectBridgeReveal } from '../connect-state';
import { putMirrors, putMappings, reloadConnectBridges } from '../connect-config-ops';
import type { ConnectInterface, ConnectMirrorRule, ConnectSignalMapping } from '../connect-types';
import { ISA_GREEN, ISA_RED } from '../isa-colors';
import { useConfigEditHold } from './connect-panel-hooks';
import { AddActionButton } from '../rv-add-action-button';
import { interfaceSignals } from './connect-panel-parts';


// ── Bridges: mirror rules & 1:1 signal mappings (plan-257) ──────────────────
//
// "Bridge" is the UI term for the direction-preserving signal transfer between
// interfaces (config fields stay `Mirrors`/`Mappings`): out stays out, in stays
// in — a protocol converter, never a direction flip.

export interface BridgesApi {
  /** null while loading; [] when loaded and empty. */
  mirrors: ConnectMirrorRule[] | null;
  mappings: ConnectSignalMapping[] | null;
  /** False when the connected gateway lacks the /config/mirrors endpoints (older EXE). */
  supported: boolean;
  error: string | null;
  setError: (msg: string | null) => void;
  saveMirrors: (next: ConnectMirrorRule[]) => Promise<void>;
  saveMappings: (next: ConnectSignalMapping[]) => Promise<void>;
  /** Refetch from the gateway (e.g. after a profile switch swapped the whole config). */
  reload: () => Promise<void>;
}

/**
 * Read + persist bridges while connected. Save errors (gateway validation) land in `error`.
 *
 * The bridges themselves live in the connect-store cache since plan-566 (R2-1),
 * so the signal cross-reference list sees them while this panel is closed;
 * the eager ConnectPanelHost owns loading on `connected` (plan-2035).
 * This hook only reads that cache and manages panel-local save errors.
 */
export function useBridges(isConnected: boolean): BridgesApi {
  const cache = useSyncExternalStore(subscribeConnectBridges, getConnectBridges);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(() => reloadConnectBridges(), []);

  useEffect(() => {
    if (!isConnected) setError(null);
  }, [isConnected]);

  const mirrors = isConnected ? cache.mirrors : null;
  const mappings = isConnected ? cache.mappings : null;
  const supported = isConnected && cache.supported;

  const saveMirrors = useCallback(async (next: ConnectMirrorRule[]) => {
    try {
      await putMirrors(next); // updates the cache on success
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save mirror rules.');
      throw err;
    }
  }, []);

  const saveMappings = useCallback(async (next: ConnectSignalMapping[]) => {
    try {
      await putMappings(next); // updates the cache on success
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save signal mappings.');
      throw err;
    }
  }, []);

  return { mirrors, mappings, supported, error, setError, saveMirrors, saveMappings, reload };
}

/** Which side(s) of a mirror rule an interface is on (plan-353 F11). */
export function mirrorRoleFor(
  interfaceId: string,
  mirrors: readonly ConnectMirrorRule[] | null | undefined,
): { isSource: boolean; isTarget: boolean } {
  let isSource = false;
  let isTarget = false;
  for (const rule of mirrors ?? []) {
    // Disabled rules describe no live flow, so they raise no badge — the row is
    // still visible in the Bridges list, which is where you go to re-enable it.
    if (!rule.enabled) continue;
    if (rule.sourceInterfaceId === interfaceId) isSource = true;
    if (rule.targetInterfaceId === interfaceId) isTarget = true;
  }
  return { isSource, isTarget };
}

/** Sink interfaces (valid mirror targets): MQTT and SHM. */
function sinkInterfaces(interfaces: ConnectInterface[]): ConnectInterface[] {
  return interfaces.filter(i => i.type === 'MQTT' || i.type === 'SHM');
}

/**
 * Compact list of all configured bridges below the interface list: mirror rules
 * (interface → sink, glob pattern) and 1:1 signal mappings, each with an enable
 * toggle and delete. Inline add-form for mirror rules; signal mappings are added
 * via the signal rows' bridge action or the Bridges menu.
 */
export function BridgeSection({
  interfaces,
  bridges,
  onAddMapping,
  onEditMapping,
}: {
  interfaces: ConnectInterface[];
  bridges: BridgesApi;
  onAddMapping: () => void;
  /** Opens the bridge dialog on an existing mapping (mode and options, plan-2227). */
  onEditMapping: (m: ConnectSignalMapping) => void;
}) {
  const creation = useConnectInterfaceCreate();
  const [addOpen, setAddOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  useConfigEditHold(addOpen);
  const [srcId, setSrcId] = useState('');
  const [dstId, setDstId] = useState('');
  const [pattern, setPattern] = useState('*');

  const mirrors = bridges.mirrors ?? [];
  const mappings = bridges.mappings ?? [];
  const count = mirrors.length + mappings.length;
  const sinks = sinkInterfaces(interfaces);

  // plan-566 R2-1: a "Used by" entry asked for one bridge row. Scroll to it,
  // tint it for a moment and clear the request so a later reopen does not replay it.
  const { revealKey } = useSyncExternalStore(subscribeConnectBridges, getConnectBridges);
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const sectionRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!revealKey || (bridges.mirrors === null && bridges.mappings === null)) return;
    setExpanded(true);
    requestConnectBridgeReveal(null);
    setFlashKey(revealKey);
    const timer = window.setTimeout(() => setFlashKey(null), 2000);
    return () => window.clearTimeout(timer);
  }, [revealKey, bridges.mirrors, bridges.mappings]);
  useEffect(() => {
    if (!expanded || !flashKey) return;
    // Also handle a reveal while the disclosure is already open.
    const row = sectionRef.current?.querySelector<HTMLElement>(`[data-bridge-key="${flashKey}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
  }, [expanded, flashKey]);
  const flashSx = (key: string) => (flashKey === key ? { bgcolor: 'rgba(255,179,0,0.16)' } : {});

  const handleAddMirror = useCallback(async () => {
    if (!srcId || !dstId) return;
    try {
      if (!await creation.create()) return;
      await bridges.saveMirrors([...(bridges.mirrors ?? []), {
        enabled: true,
        sourceInterfaceId: srcId,
        targetInterfaceId: dstId,
        signalPattern: pattern.trim() || '*',
        topicPrefix: '',
      }]);
      setAddOpen(false);
      setSrcId(''); setDstId(''); setPattern('*');
    } catch { /* error surfaced via bridges.error */ }
  }, [bridges, srcId, dstId, pattern]);

  const rowSx = { display: 'flex', alignItems: 'center', gap: 0.5, px: 0.5, py: 0.25, borderRadius: 0.5, '&:hover': { bgcolor: 'rgba(255,255,255,0.04)' } } as const;

  return (
    <Box ref={sectionRef} sx={{ flexShrink: 0, pt: 1 }}>
      {creation.dialog}
      <Divider sx={{ borderColor: 'rgba(255,255,255,0.08)', mb: 0.5 }} />
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
        <ButtonBase aria-expanded={expanded} aria-label={`Bridges (${count})`} onClick={() => setExpanded(v => !v)}
          sx={{ display: 'flex', gap: 0.5, flex: 1, justifyContent: 'flex-start', py: 0.5, color: INK_MID,
            '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}>
          {expanded ? <ExpandLess sx={{ fontSize: ICON_SIZE.sm }} /> : <ExpandMore sx={{ fontSize: ICON_SIZE.sm }} />}
          <Typography component="span" sx={{ fontSize: FS.body }}>Bridges ({count})</Typography>
        </ButtonBase>
      </Box>
      <Collapse in={expanded} onEntered={() => {
        if (flashKey) sectionRef.current?.querySelector<HTMLElement>(`[data-bridge-key="${flashKey}"]`)?.scrollIntoView?.({ block: 'nearest' });
      }}>

        {bridges.error && (
          <Typography sx={{ fontSize: 11, color: ISA_RED, mb: 0.5 }}>{bridges.error}</Typography>
        )}

        {/* Inline add-mirror form */}
        <Collapse in={addOpen}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 0.5, flexWrap: 'wrap' }}>
            <FormControl size="small" variant="standard" sx={{ minWidth: 90 }}>
              <Select displayEmpty value={srcId} onChange={(e) => setSrcId(e.target.value)}
                inputProps={{ 'aria-label': 'Mirror source interface' }} sx={{ fontSize: FS.label }}>
                <MenuItem value="" disabled sx={{ fontSize: 12 }}>Source…</MenuItem>
                {interfaces.filter(i => i.id !== dstId).map(i => (
                  <MenuItem key={i.id} value={i.id} sx={{ fontSize: 12 }}>{i.id}</MenuItem>
                ))}
              </Select>
            </FormControl>
            <SwapHoriz sx={{ fontSize: 14, color: 'rgba(255,255,255,0.4)' }} />
            <FormControl size="small" variant="standard" sx={{ minWidth: 110 }}>
              <Select displayEmpty value={dstId} onChange={(e) => setDstId(e.target.value)}
                inputProps={{ 'aria-label': 'Mirror target interface' }} sx={{ fontSize: FS.label }}>
                <MenuItem value="" disabled sx={{ fontSize: 12 }}>Target (MQTT/SHM)…</MenuItem>
                {sinks.filter(i => i.id !== srcId).map(i => (
                  <MenuItem key={i.id} value={i.id} sx={{ fontSize: 12 }}>{i.id}</MenuItem>
                ))}
              </Select>
            </FormControl>
            <TextField
              size="small" variant="standard" value={pattern}
              onChange={(e) => setPattern(e.target.value)}
              placeholder="*"
              inputProps={{ 'aria-label': 'Mirror signal pattern' }}
              sx={{ width: 64, '& .MuiInputBase-input': { fontSize: 11 } }}
            />
            <Button size="small" disabled={!srcId || !dstId} onClick={() => void handleAddMirror()} sx={{ fontSize: 10, textTransform: 'none', minWidth: 0 }}>
              Add
            </Button>
          </Box>
          {sinks.length === 0 && (
            <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.6)', mb: 0.5 }}>
              No MQTT/SHM sink interface yet — use the interface actions menu to create a mirror target.
            </Typography>
          )}
        </Collapse>

        {mirrors.map((m, idx) => (
          <Box key={`mi-${idx}`} data-bridge-key={`mirror:${idx}`} sx={{ ...rowSx, ...flashSx(`mirror:${idx}`) }}>
            <Switch
              size="small" checked={m.enabled}
              inputProps={{ 'aria-label': `Enable mirror ${m.sourceInterfaceId} to ${m.targetInterfaceId}` }}
              onChange={(e) => void bridges.saveMirrors(mirrors.map((x, i) => i === idx ? { ...x, enabled: e.target.checked } : x)).catch(() => {})}
              sx={{ transform: 'scale(0.6)', transformOrigin: 'center left', mr: -0.5 }}
            />
            <Typography sx={{ fontSize: 10, fontFamily: 'monospace', color: 'rgba(255,255,255,0.8)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {m.sourceInterfaceId} → {m.targetInterfaceId}
              {m.signalPattern && m.signalPattern !== '*' ? `  (${m.signalPattern})` : ''}
            </Typography>
            <Chip label="mirror" size="small" sx={{ height: 14, fontSize: 9, bgcolor: 'rgba(79,195,247,0.15)', color: '#4fc3f7' }} />
            <IconButton
              size="small"
              aria-label={`Delete mirror ${m.sourceInterfaceId} to ${m.targetInterfaceId}`}
              onClick={() => void bridges.saveMirrors(mirrors.filter((_, i) => i !== idx)).catch(() => {})}
              sx={{ p: 0.2, color: 'rgba(255,255,255,0.5)', '&:hover': { color: ISA_RED } }}
            >
              <Delete sx={{ fontSize: 12 }} />
            </IconButton>
          </Box>
        ))}

        {mappings.map((m, idx) => (
          <Box key={`ma-${idx}`} data-bridge-key={`mapping:${idx}`} sx={{ ...rowSx, ...flashSx(`mapping:${idx}`) }}>
            <Switch
              size="small" checked={m.enabled}
              inputProps={{ 'aria-label': `Enable mapping ${m.sourceSignal} to ${m.destSignal}` }}
              onChange={(e) => void bridges.saveMappings(mappings.map((x, i) => i === idx ? { ...x, enabled: e.target.checked } : x)).catch(() => {})}
              sx={{ transform: 'scale(0.6)', transformOrigin: 'center left', mr: -0.5 }}
            />
            <Typography sx={{ fontSize: 10, fontFamily: 'monospace', color: 'rgba(255,255,255,0.8)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {m.sourceSignal} → {m.destSignal}
            </Typography>
            <Chip label={mappingConversionLabel(m)} size="small" sx={{ height: 14, fontSize: 9, bgcolor: 'rgba(102,187,106,0.15)', color: ISA_GREEN }} />
            <IconButton
              size="small"
              aria-label={`Edit mapping ${m.sourceSignal} to ${m.destSignal}`}
              onClick={() => onEditMapping(m)}
              sx={{ p: 0.2, color: 'rgba(255,255,255,0.5)', '&:hover': { color: 'primary.main' } }}
            >
              <Edit sx={{ fontSize: 12 }} />
            </IconButton>
            <IconButton
              size="small"
              aria-label={`Delete mapping ${m.sourceSignal} to ${m.destSignal}`}
              onClick={() => void bridges.saveMappings(mappings.filter((_, i) => i !== idx)).catch(() => {})}
              sx={{ p: 0.2, color: 'rgba(255,255,255,0.5)', '&:hover': { color: ISA_RED } }}
            >
              <Delete sx={{ fontSize: 12 }} />
            </IconButton>
          </Box>
        ))}

        {/* R-ADD (a), plan-2701: one add at the end of the bridges, the kind in its menu. */}
        <AddActionButton label="Add bridge…" menuOpen={!!menuAnchor} data-testid="connect-add-bridge"
          variant={count === 0 ? 'primary' : 'outline'}
          onClick={e => setMenuAnchor(e.currentTarget)} />
        <Menu anchorEl={menuAnchor} open={!!menuAnchor} onClose={() => setMenuAnchor(null)}>
          <MenuItem onClick={() => { setMenuAnchor(null); setAddOpen(true); }} sx={{ fontSize: FS.body }}>Mirror…</MenuItem>
          <MenuItem onClick={() => { setMenuAnchor(null); onAddMapping(); }} sx={{ fontSize: FS.body }}>Mapping…</MenuItem>
        </Menu>
      </Collapse>
    </Box>
  );
}

// ── Signal-config profiles + historian settings ──────────────────────────────
// Moved to ConnectOptionsWindow.tsx (CONNECT Settings floating window).

/**
 * Dialog to create a 1:1 signal mapping (bridge): source signal → destination signal of another
 * interface. Opened from a signal row's bridge action (source pre-filled) or the Bridges header.
 */
export function AddMappingDialog({
  open,
  sourceSignal,
  initial,
  conversionSupported,
  interfaces,
  bridges,
  onClose,
}: {
  open: boolean;
  sourceSignal: string;
  /** Edit this mapping (same pair = replaced on save, plan-2227); absent = a new mapping. */
  initial?: ConnectSignalMapping;
  /** The gateway takes conversion modes (`/health` `mappingConversion`); an older one would drop `mode` silently. */
  conversionSupported: boolean;
  interfaces: ConnectInterface[];
  bridges: BridgesApi;
  onClose: () => void;
}) {
  useConfigEditHold(open);
  const [source, setSource] = useState(initial?.sourceSignal ?? sourceSignal);
  const [dest, setDest] = useState(initial?.destSignal ?? '');
  // plan-2227 Phase 5: conversion mode + the options it reads (legacy coercion without a mode).
  const [options, setOptions] = useState<ConnectSignalMapping>(
    () => initial ?? { enabled: true, sourceSignal: '', destSignal: '', coercion: 'Strict' });
  const [error, setError] = useState<string | null>(null);
  // Number fields whose text is not a valid number (Codex review: never save a silent default).
  const [invalidFields, setInvalidFields] = useState<ReadonlySet<string>>(() => new Set());
  const onInvalid = useCallback((field: string, invalid: boolean) => {
    setInvalidFields((prev) => {
      if (prev.has(field) === invalid) return prev;
      const next = new Set(prev);
      if (invalid) next.add(field); else next.delete(field);
      return next;
    });
  }, []);
  const problem = invalidFields.size > 0
    ? `${[...invalidFields].join(', ')}: enter a valid number`
    : options.mode && !conversionSupported
      ? 'This CONNECT version cannot convert; update CONNECT or choose 1:1'
      : mappingDraftProblem(options);

  // All known signal names for the datalist suggestions.
  const allNames = useMemo(
    () => interfaces.flatMap(i => interfaceSignals(i).map(s => s.name)).filter(Boolean).sort(),
    [interfaces]);

  const handleAdd = useCallback(async () => {
    const src = source.trim();
    const dst = dest.trim();
    if (!src || !dst || src === dst || problem) return;
    const next = mappingForSave({ ...options, enabled: initial?.enabled ?? true, sourceSignal: src, destSignal: dst });
    // The pair is the identity: an edited or re-added pair replaces the old entry in place.
    const same = (m: ConnectSignalMapping, a: string, b: string) => m.sourceSignal === a && m.destSignal === b;
    const list = bridges.mappings ?? [];
    const at = list.findIndex(m => same(m, initial?.sourceSignal ?? src, initial?.destSignal ?? dst));
    const kept = list.filter((m, i) => i !== at && !same(m, src, dst));
    if (at >= 0) kept.splice(Math.min(at, kept.length), 0, next); else kept.push(next);
    try {
      await bridges.saveMappings(kept);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save mapping.');
    }
  }, [bridges, source, dest, options, initial, problem, onClose]);

  return (
    <RvDialog open={open} onClose={onClose} maxWidth="xs" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: 14 }}>
        <SwapHoriz sx={{ color: 'primary.main' }} />
        Bridge Signal
      </DialogTitle>
      <DialogContent sx={{ pt: 1 }}>
        <Typography sx={{ fontSize: 11, color: 'rgba(255,255,255,0.65)', mb: 1.5 }}>
          Writes the value of the source signal to the destination signal of another interface.
          Direction-preserving — no direction flip, a pure protocol bridge.
        </Typography>
        {error && <Typography sx={{ fontSize: 11, color: ISA_RED, mb: 1 }}>{error}</Typography>}
        <TextField
          fullWidth size="small" label="Source signal" value={source}
          onChange={(e) => setSource(e.target.value)}
          inputProps={{ list: 'rv-bridge-signal-names' }}
          sx={{ mb: 1.5, mt: 0.5 }}
        />
        <TextField
          fullWidth size="small" label="Destination signal" value={dest}
          onChange={(e) => setDest(e.target.value)}
          inputProps={{ list: 'rv-bridge-signal-names' }}
          sx={{ mb: 1 }}
        />
        <datalist id="rv-bridge-signal-names">
          {allNames.map(n => <option key={n} value={n} />)}
        </datalist>
        <MappingOptionsFields value={options} onChange={setOptions} onInvalid={onInvalid} conversionSupported={conversionSupported} />
        {problem && <Typography sx={{ fontSize: 11, color: ISA_RED, mt: 0.5 }}>{problem}</Typography>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} sx={{ textTransform: 'none' }}>Cancel</Button>
        <Button
          variant="contained"
          disabled={!source.trim() || !dest.trim() || source.trim() === dest.trim() || problem !== null}
          onClick={() => void handleAdd()}
          sx={{ textTransform: 'none' }}
        >
          {initial ? 'Save Bridge' : 'Add Bridge'}
        </Button>
      </DialogActions>
    </RvDialog>
  );
}
