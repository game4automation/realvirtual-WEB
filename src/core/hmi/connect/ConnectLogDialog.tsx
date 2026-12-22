// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState, useCallback, useRef, useEffect } from 'react';
import { Box, Typography, IconButton, MenuItem, Select, FormControl, Tooltip } from '@mui/material';
import { PlayArrow, Pause, ClearAll, ContentCopy, Check } from '@mui/icons-material';
import { FloatingPanel } from '../FloatingPanel';
import { RV_SCROLL_CLASS } from '../shared-sx';
import { fetchLogs } from '../connect-config-ops';
import type { ConnectLogEntry } from '../connect-types';
import { ISA_GREEN, ISA_RED, ISA_AMBER } from '../isa-colors';

const CONNECT_LOG_WINDOW = { panelId: 'connect-log' } as const;


// ── Connect Log Window (polls /logs, level filter, auto-scroll) ───────────

const LOG_POLL_MS = 1000;
const LOG_MAX_ROWS = 2000;
// The dialog is a FloatingPanel (zIndex 1500); MUI menus portal to body at zIndex 1300 and
// would open BEHIND the panel without an explicit bump.
const LOG_MENU_Z = 2000;

/** Color a log line by its level — state colors for abnormal levels, ink for the rest
 *  (Instrument Blue stays reserved for actionable/selected elements). */
function logLevelColor(level: string): string {
  const l = level.toLowerCase();
  if (l === 'error' || l === 'critical') return ISA_RED;
  if (l === 'warning' || l === 'warn') return ISA_AMBER;
  if (l === 'information' || l === 'info') return 'rgba(255,255,255,0.75)';
  if (l === 'debug' || l === 'trace') return 'rgba(255,255,255,0.5)';
  return 'rgba(255,255,255,0.55)';
}

/** Canonical short level tag ("DBG"/"INF"/"WRN"/"ERR") — never a truncation artifact like "DEBU". */
function logLevelShort(level: string): string {
  const l = level.toLowerCase();
  if (l === 'critical') return 'CRIT';
  if (l === 'error') return 'ERR';
  if (l === 'warning' || l === 'warn') return 'WRN';
  if (l === 'information' || l === 'info') return 'INF';
  if (l === 'debug') return 'DBG';
  if (l === 'trace') return 'TRC';
  return level.slice(0, 4).toUpperCase();
}

/** Short HH:MM:SS from an ISO timestamp (gateway logs are UTC ISO strings). */
function logTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleTimeString();
}

/** Serialize log entries to plain text for the clipboard (one line per entry). */
function logEntriesToText(entries: ConnectLogEntry[]): string {
  return entries
    .map((e) => {
      const iface = e.iface ? ` [${e.iface}]` : '';
      return `${e.time} ${e.level.toUpperCase()}${iface} ${e.category}: ${e.message}`;
    })
    .join('\n');
}

/**
 * Log window. Opens as a modal dialog and tails CONNECT's /logs endpoint incrementally
 * (via the `latest` sequence number) with level + interface filtering, pause, clear,
 * copy-to-clipboard, and auto-scroll.
 */
export function ConnectLogDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [entries, setEntries] = useState<ConnectLogEntry[]>([]);
  const [level, setLevel] = useState<string>('Debug');
  const [iface, setIface] = useState<string>('');
  const [ifaces, setIfaces] = useState<string[]>([]);
  const [paused, setPaused] = useState(false);
  const [copied, setCopied] = useState(false);
  const sinceRef = useRef(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const atBottomRef = useRef(true);

  // Re-query from scratch when the window (re)opens or a filter changes.
  useEffect(() => {
    if (!open) return;
    sinceRef.current = 0;
    setEntries([]);
  }, [open, level, iface]);

  useEffect(() => {
    if (!open || paused) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const { latest, interfaces, entries: fresh } = await fetchLogs(
          sinceRef.current, 500, level || undefined, iface || undefined);
        if (cancelled) return;
        const wasInitial = sinceRef.current === 0;
        sinceRef.current = latest;
        if (interfaces) setIfaces(interfaces);
        if (fresh.length === 0) return;
        setEntries(prev => {
          const merged = wasInitial ? fresh : [...prev, ...fresh];
          return merged.length > LOG_MAX_ROWS ? merged.slice(merged.length - LOG_MAX_ROWS) : merged;
        });
      } catch {
        // Gateway unreachable — keep the last entries, retry on next tick.
      }
    };
    poll();
    const id = setInterval(poll, LOG_POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [open, paused, level, iface]);

  const handleCopy = useCallback(() => {
    void navigator.clipboard.writeText(logEntriesToText(entries)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }).catch(() => { /* clipboard unavailable (insecure context) — ignore */ });
  }, [entries]);

  // Auto-scroll to the newest line unless the user scrolled up.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && atBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [entries]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (el) atBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  }, []);

  // Controls live in the FloatingPanel title bar; stop mousedown so using them never drags the window.
  const toolbar = (
    <Box onMouseDown={(e) => e.stopPropagation()} sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
      <FormControl size="small" variant="standard">
        <Select
          value={level}
          onChange={(e) => setLevel(e.target.value)}
          disableUnderline
          inputProps={{ 'aria-label': 'Minimum log level' }}
          sx={{ fontSize: 11, '& .MuiSelect-select': { py: 0.25 } }}
          MenuProps={{ sx: { zIndex: LOG_MENU_Z } }}
        >
          <MenuItem value="Debug" sx={{ fontSize: 12 }}>Debug</MenuItem>
          <MenuItem value="Warning" sx={{ fontSize: 12 }}>Warning</MenuItem>
          <MenuItem value="Error" sx={{ fontSize: 12 }}>Error</MenuItem>
        </Select>
      </FormControl>
      <FormControl size="small" variant="standard" sx={{ maxWidth: 160 }}>
        <Select
          value={iface}
          onChange={(e) => setIface(e.target.value)}
          displayEmpty
          disableUnderline
          inputProps={{ 'aria-label': 'Filter log by interface' }}
          sx={{ fontSize: 11, '& .MuiSelect-select': { py: 0.25 } }}
          MenuProps={{ sx: { zIndex: LOG_MENU_Z } }}
        >
          <MenuItem value="" sx={{ fontSize: 12 }}>All interfaces</MenuItem>
          {ifaces.map((name) => (
            <MenuItem key={name} value={name} sx={{ fontSize: 12 }}>{name}</MenuItem>
          ))}
        </Select>
      </FormControl>
      <Tooltip title={copied ? 'Copied' : 'Copy log to clipboard'}>
        <span>
          <IconButton size="small" aria-label="Copy log to clipboard" onClick={handleCopy} disabled={entries.length === 0} sx={{ p: 0.3 }}>
            {copied ? <Check sx={{ fontSize: 16, color: ISA_GREEN }} /> : <ContentCopy sx={{ fontSize: 16 }} />}
          </IconButton>
        </span>
      </Tooltip>
      <Tooltip title={paused ? 'Resume' : 'Pause'}>
        <IconButton size="small" aria-label={paused ? 'Resume log tail' : 'Pause log tail'} onClick={() => setPaused(p => !p)} sx={{ p: 0.3 }}>
          {paused ? <PlayArrow sx={{ fontSize: 16 }} /> : <Pause sx={{ fontSize: 16 }} />}
        </IconButton>
      </Tooltip>
      <Tooltip title="Clear view">
        <IconButton size="small" aria-label="Clear log view" onClick={() => setEntries([])} sx={{ p: 0.3 }}>
          <ClearAll sx={{ fontSize: 16 }} />
        </IconButton>
      </Tooltip>
    </Box>
  );

  return (
    <FloatingPanel
      open={open}
      onClose={onClose}
      // X/Escape = `ui.panel.close {panelId:'connect-log'}` while ConnectPanel registers it (plan-2578 P4).
      registeredWindow={CONNECT_LOG_WINDOW}
      title="Log"
      panelId="connect-log"
      defaultWidth={640}
      defaultHeight={360}
      toolbar={toolbar}
    >
      <Box
        ref={scrollRef}
        onScroll={handleScroll}
        className={RV_SCROLL_CLASS}
        sx={{ flex: 1, minHeight: 0, overflow: 'auto', bgcolor: 'rgba(0,0,0,0.3)', p: 1, fontFamily: 'monospace' }}
      >
          {entries.length === 0 ? (
            <Typography sx={{ fontSize: 11, color: 'rgba(255,255,255,0.55)', textAlign: 'center', py: 3 }}>
              {paused ? 'Paused.' : 'No log entries.'}
            </Typography>
          ) : (
            entries.map((e) => (
              <Box key={e.seq} sx={{ display: 'flex', gap: 0.75, alignItems: 'baseline', py: 0.1 }}>
                <Typography component="span" sx={{ fontSize: 10, color: 'rgba(255,255,255,0.55)', fontFamily: 'monospace', flexShrink: 0 }}>
                  {logTime(e.time)}
                </Typography>
                <Typography component="span" sx={{ fontSize: 10, fontWeight: 600, color: logLevelColor(e.level), fontFamily: 'monospace', flexShrink: 0, minWidth: 34 }}>
                  {logLevelShort(e.level)}
                </Typography>
                {e.iface ? (
                  <Typography component="span" sx={{ fontSize: 10, color: 'rgba(255,255,255,0.7)', fontWeight: 600, fontFamily: 'monospace', flexShrink: 0 }}>
                    [{e.iface}]
                  </Typography>
                ) : null}
                <Typography component="span" sx={{ fontSize: 10, color: 'rgba(255,255,255,0.55)', fontFamily: 'monospace', flexShrink: 0 }}>
                  {e.category}
                </Typography>
                <Typography component="span" sx={{ fontSize: 10, color: 'rgba(255,255,255,0.85)', fontFamily: 'monospace', wordBreak: 'break-word' }}>
                  {e.message}
                </Typography>
              </Box>
            ))
          )}
      </Box>
    </FloatingPanel>
  );
}
