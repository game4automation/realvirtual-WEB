// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState, useSyncExternalStore, useCallback, useRef, useMemo, useEffect } from 'react';
import { Box, Typography, IconButton, Button, TextField, Chip, Checkbox, DialogTitle, DialogContent, DialogActions, MenuItem, Menu, Select, FormControl, InputLabel, CircularProgress, InputAdornment, Tooltip, FormControlLabel, Snackbar, Alert } from '@mui/material';
import { RvDialog } from '../RvDialog';
import { Search, SelectAll, Deselect, Upload, Article } from '@mui/icons-material';
import { useConnectInterfaceCreate } from '../connect-interface-create-ui';
import { RV_SCROLL_CLASS } from '../shared-sx';
import { subscribeConnectStore, getConnectSnapshot } from '../connect-state';
import { startDiscovery, importTagTable, importMultiTabTagTable, importS7TagTable, importSewSymbolTable } from '../connect-signal-ops';
import { fetchInterfaces } from '../connect-config-ops';
import type { ConnectInterface } from '../connect-types';
import { parseTagTable, readWorkbookSheets, buildTopicsFromRows, type ParsedTagTable, type ParsedMultiTabTable } from '../../import/s7-tag-table';
import { detectFormat, parseSewSymbolTable, SEW_DEFAULT_RECEIVE_TOPIC, SEW_DEFAULT_PUBLISH_TOPIC, SEW_DEFAULT_RECEIVE_ENCODING, SEW_DEFAULT_PUBLISH_ENCODING, SEW_DEFAULT_PUBLISH_INTERVAL_MS, type SewEncoding, type SewImportResult } from '../../import/sew-symbol-table';
import { ISA_RED, ISA_AMBER } from '../isa-colors';
import { supportsFsAccess, saveLastFileHandle, getLastFileHandle, clearLastFileHandle, ensureReadPermission } from '../import-file-handle-store';
import { loadInterfaceSettings, saveInterfaceSettings } from '../../../interfaces/interface-settings-store';
import { useConfigEditHold } from './connect-panel-hooks';
import { MQTT_ENCODINGS } from './MqttTopicEditDialog';


// ── Import S7 Tag Table Dialog ────────────────────────────────────────────

export function ImportTagTableDialog({
  open,
  interfaces,
  initialTargetId,
  onClose,
}: {
  open: boolean;
  interfaces: ConnectInterface[];
  initialTargetId: string | null;
  onClose: () => void;
}) {
  useConfigEditHold(open);
  const creation = useConnectInterfaceCreate();
  const mqttInterfaces = useMemo(() => interfaces.filter(i => i.type === 'MQTT'), [interfaces]);
  const s7Interfaces = useMemo(() => interfaces.filter(i => i.type === 'S7'), [interfaces]);

  const [target, setTarget] = useState<string>(initialTargetId ?? '__new__');
  // Opened via an interface's own Import button → the target is that interface;
  // no Target selector, just the file picker. The global Import button (header)
  // passes null and keeps the selector (incl. "New MQTT Interface").
  const fixedTarget = useMemo(
    () => initialTargetId !== null && interfaces.some(i => i.id === initialTargetId),
    [initialTargetId, interfaces],
  );
  // Target is an existing S7 interface → push the parsed tags as its flat `signals`
  // list (direct process-image / flag read) instead of an MQTT ProcessImage topic.
  const targetIsS7 = useMemo(
    () => interfaces.some(i => i.id === target && i.type === 'S7'),
    [interfaces, target],
  );
  const [brokerUrl, setBrokerUrl] = useState('mqtt://localhost:1883');
  const [topic, setTopic] = useState('rv/plc/process-image/raw');
  const [parsed, setParsed] = useState<ParsedTagTable | null>(null);
  const [fileName, setFileName] = useState('');
  const [parseError, setParseError] = useState<string | null>(null);
  const [pushing, setPushing] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);

  // SEW symbol-table import state (plan-457) — two Json topics, receive + publish.
  const [sew, setSew] = useState<SewImportResult | null>(null);
  const [sewReceiveTopic, setSewReceiveTopic] = useState(SEW_DEFAULT_RECEIVE_TOPIC);
  const [sewPublishTopic, setSewPublishTopic] = useState(SEW_DEFAULT_PUBLISH_TOPIC);
  const [sewReceiveEncoding, setSewReceiveEncoding] = useState<SewEncoding>(SEW_DEFAULT_RECEIVE_ENCODING);
  const [sewPublishEncoding, setSewPublishEncoding] = useState<SewEncoding>(SEW_DEFAULT_PUBLISH_ENCODING);
  const [sewInterval, setSewInterval] = useState(String(SEW_DEFAULT_PUBLISH_INTERVAL_MS));
  const isSew = sew !== null;
  const sewOutCount = sew ? sew.rows.filter(r => r.direction === 'PLC_OUT').length : 0;
  const sewInCount = sew ? sew.rows.filter(r => r.direction === 'PLC_IN').length : 0;

  // Multi-Tab (xlsx) import state — one MQTT topic per matching tab.
  const [multiTab, setMultiTab] = useState<ParsedMultiTabTable | null>(null);
  const [sheetPattern, setSheetPattern] = useState('');
  const [forceAllAsOutput, setForceAllAsOutput] = useState(false); // per-import, never persisted
  const [topicPrefix, setTopicPrefix] = useState('');
  // Raw workbook rows, read once per file; changing the pattern/prefix/output options
  // re-filters these synchronously via buildTopicsFromRows (no re-read per keystroke).
  const [xlsxSheets, setXlsxSheets] = useState<Awaited<ReturnType<typeof readWorkbookSheets>> | null>(null);
  const isMultiTab = multiTab !== null;

  // Remembered handle (Chromium FS Access) for one-click "Re-open" of the last file.
  const [lastHandleName, setLastHandleName] = useState<string | null>(null);
  const lastHandleRef = useRef<FileSystemFileHandle | null>(null);
  const [reopenNote, setReopenNote] = useState<string | null>(null);

  // Per-tab selection — which sheets to actually import (defaults to all matching).
  const [selectedSheets, setSelectedSheets] = useState<Set<string>>(new Set());
  // Reset selection to "all" whenever the matching set of tabs changes
  // (pattern edits change it; prefix / force-output edits keep it).
  const sheetSig = multiTab ? multiTab.topics.map(t => t.sheetName).join('|') : '';
  useEffect(() => {
    if (!multiTab) { setSelectedSheets(new Set()); return; }
    setSelectedSheets(new Set(multiTab.topics.map(t => t.sheetName)));
  }, [sheetSig]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggleSheet = useCallback((sheet: string) => {
    setSelectedSheets(prev => {
      const next = new Set(prev);
      if (next.has(sheet)) next.delete(sheet); else next.add(sheet);
      return next;
    });
  }, []);
  const chosenTopics = useMemo(
    () => (multiTab ? multiTab.topics.filter(t => selectedSheets.has(t.sheetName)) : []),
    [multiTab, selectedSheets],
  );
  const chosenSignalCount = useMemo(
    () => chosenTopics.reduce((sum, t) => sum + t.signals.length, 0),
    [chosenTopics],
  );

  // Topic browse: discover topics on the broker and pick one instead of typing.
  const snap = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const [topicMenuAnchor, setTopicMenuAnchor] = useState<HTMLElement | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const discoveredTopics = useMemo(
    () => [...new Set(snap.discoveredSignals.map(s => s.browsePath || s.displayName).filter(Boolean))],
    [snap.discoveredSignals],
  );
  const handleBrowseTopics = useCallback(async (anchor: HTMLElement) => {
    if (target === '__new__') return; // discovery needs a running worker on an existing interface
    setBrowsing(true);
    try { await startDiscovery(target); } finally { setBrowsing(false); }
    setTopicMenuAnchor(anchor);
  }, [target]);

  // Sync state when the dialog opens with a (possibly different) target.
  useEffect(() => {
    if (!open) return;
    const tgt = initialTargetId ?? '__new__';
    setTarget(tgt);
    setParsed(null);
    setMultiTab(null);
    setSew(null);
    setSewReceiveTopic(SEW_DEFAULT_RECEIVE_TOPIC);
    setSewPublishTopic(SEW_DEFAULT_PUBLISH_TOPIC);
    setSewReceiveEncoding(SEW_DEFAULT_RECEIVE_ENCODING);
    setSewPublishEncoding(SEW_DEFAULT_PUBLISH_ENCODING);
    setSewInterval(String(SEW_DEFAULT_PUBLISH_INTERVAL_MS));
    setXlsxSheets(null);
    setFileName('');
    setParseError(null);
    setPushError(null);
    setReopenNote(null);
    setForceAllAsOutput(false); // F6: per-import, always starts unchecked.
    // Pre-fill pattern / prefix from the last import so users don't retype them.
    const settings = loadInterfaceSettings();
    setSheetPattern(settings.lastSheetPattern ?? '');
    setTopicPrefix(settings.lastTopicPrefix ?? '');
    setLastHandleName(null);
    lastHandleRef.current = null;
    const existing = interfaces.find(i => i.id === initialTargetId);
    if (existing) {
      setBrokerUrl((existing.brokerUrl as string) ?? 'mqtt://localhost:1883');
    }
    // Offer "Re-open" of the last picked file (Chromium FS Access only).
    if (supportsFsAccess()) {
      let cancelled = false;
      void getLastFileHandle('lastSignalTable').then((handle) => {
        if (cancelled || !handle) return;
        lastHandleRef.current = handle;
        setLastHandleName(handle.name || settings.lastSignalTableName || null);
      });
      return () => { cancelled = true; };
    }
    return undefined;
  }, [open, initialTargetId, interfaces]);

  /**
   * Parse a chosen File (xlsx → multi-tab, csv → single-sheet) and persist the
   * last-used file name / pattern / prefix so the next import pre-selects them.
   * Shared by the file picker and the "Re-open" path.
   */
  const processFile = useCallback(async (file: File) => {
    setFileName(file.name);
    // Multi-Tab (one MQTT topic per tab) applies only to xlsx pushed to an MQTT
    // target. An S7 target always takes the flat single-sheet path (csv / sdf / xlsx).
    const isXlsx = /\.xlsx?$/i.test(file.name);
    // plan-457: a plain csv pushed at an MQTT target may be a SEW symbol table
    // (Name;Type;Direction, no address column). `.sdf` is always a TIA export.
    const mayBeSew = !targetIsS7 && !isXlsx && !/\.sdf$/i.test(file.name);
    try {
      if (mayBeSew && detectFormat(await file.text()) === 'sew') {
        setXlsxSheets(null);
        setSew(parseSewSymbolTable(await file.text()));
        setParsed(null);
        setMultiTab(null);
        setParseError(null);
      } else if (isXlsx && !targetIsS7) {
        // Multi-Tab: read the workbook once, then filter synchronously.
        const sheets = await readWorkbookSheets(file);
        setXlsxSheets(sheets);
        setMultiTab(buildTopicsFromRows(sheets, { sheetPattern, forceAllAsOutput, topicPrefix }));
        setParsed(null);
        setSew(null);
        setParseError(null);
      } else {
        // Single-Sheet (csv / sdf / S7-target xlsx): flat tag list.
        setXlsxSheets(null);
        const result = await parseTagTable(file);
        setParsed(result);
        setMultiTab(null);
        setSew(null);
        setParseError(null);
      }
      // Privacy: only metadata is persisted — never file contents.
      const settings = loadInterfaceSettings();
      saveInterfaceSettings({
        ...settings,
        lastSignalTableName: file.name,
        lastSheetPattern: sheetPattern,
        lastTopicPrefix: topicPrefix,
      });
    } catch (err) {
      setParsed(null);
      setMultiTab(null);
      setSew(null);
      setParseError(err instanceof Error ? err.message : 'Import failed.');
    }
  }, [sheetPattern, forceAllAsOutput, topicPrefix, targetIsS7]);

  const handlePickFile = useCallback(async () => {
    setParseError(null);
    setReopenNote(null);
    // Chromium: native picker returns a re-usable FileSystemFileHandle.
    if (supportsFsAccess()) {
      try {
        const [handle] = await window.showOpenFilePicker!({
          types: [{
            description: 'Signal table',
            accept: {
              'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': ['.xlsx'],
              'text/csv': ['.csv'],
              'text/plain': ['.sdf'],
            },
          }],
        });
        if (!handle) return;
        const file = await handle.getFile();
        await saveLastFileHandle('lastSignalTable', handle);
        lastHandleRef.current = handle;
        setLastHandleName(handle.name);
        await processFile(file);
      } catch (err) {
        // User cancelled the native dialog — not an error.
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setParseError(err instanceof Error ? err.message : 'Import failed.');
      }
      return;
    }
    // Fallback: classic <input>; only the file name can be remembered.
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.xlsx,.csv,.sdf';
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;
      await processFile(file);
    };
    input.click();
  }, [processFile]);

  /** Re-open the previously imported file via its stored handle (Chromium). */
  const handleReopenLast = useCallback(async () => {
    setParseError(null);
    setReopenNote(null);
    const handle = lastHandleRef.current;
    if (!handle) return;
    const ok = await ensureReadPermission(handle);
    if (!ok) {
      setReopenNote('Access to the last file was denied — please choose it again.');
      return;
    }
    try {
      const file = await handle.getFile();
      await processFile(file);
    } catch {
      // File moved / deleted / revoked — drop the stale handle and fall back.
      lastHandleRef.current = null;
      setLastHandleName(null);
      void clearLastFileHandle('lastSignalTable');
      setReopenNote('The last file is no longer available — please choose it again.');
    }
  }, [processFile]);

  // Re-filter live when the pattern / output / prefix options change — pure and
  // synchronous over the already-read rows, so typing never re-reads the file.
  useEffect(() => {
    if (!xlsxSheets) return;
    setMultiTab(buildTopicsFromRows(xlsxSheets, { sheetPattern, forceAllAsOutput, topicPrefix }));
    setParseError(null);
  }, [xlsxSheets, sheetPattern, forceAllAsOutput, topicPrefix]);

  const handlePush = useCallback(async () => {
    setPushError(null);
    setPushing(true);
    try {
      const prepared = await creation.create();
      if (!prepared) { setPushing(false); return; }
      if (targetIsS7) {
        // S7 target: push the flat tag list as the interface's `signals` (direct
        // process-image / flag read). No broker, no topic.
        if (!parsed || parsed.tags.length === 0) { setPushing(false); return; }
        await importS7TagTable(target, parsed.tags);
        await fetchInterfaces();
      } else if (isSew) {
        // SEW symbol table → two Json topics (receive + cyclic publish), plan-457.
        if (!sew || sew.rows.length === 0) { setPushing(false); return; }
        if (target !== '__new__') await fetchInterfaces();
        const parsedInterval = Number.parseInt(sewInterval, 10);
        await importSewSymbolTable({
          preparedContext: prepared.preparedContext,
          rows: sew.rows,
          brokerUrl,
          targetInterfaceId: target === '__new__' ? null : target,
          receiveTopic: sewReceiveTopic.trim(),
          publishTopic: sewPublishTopic.trim(),
          receiveEncoding: sewReceiveEncoding,
          publishEncoding: sewPublishEncoding,
          publishIntervalMs: Number.isFinite(parsedInterval)
            ? parsedInterval
            : SEW_DEFAULT_PUBLISH_INTERVAL_MS,
        });
        await fetchInterfaces();
      } else if (isMultiTab) {
        // Multi-Tab → one InterfaceConfig with the selected topics (F9/F10).
        if (!multiTab || chosenTopics.length === 0) { setPushing(false); return; }
        let interfaceId = target;
        if (target === '__new__') {
          // Create the interface first so a stable id exists for the replacing PUT.
          // addInterface returns the server-created interface (with its real id) and
          // appends it to the store, so importMultiTabTagTable finds it directly.
          const result = await creation.create({ destination: prepared.destination, interface: { type: 'MQTT', enabled: true, brokerUrl } as Omit<ConnectInterface, 'id' | 'signals'> });
          if (!result?.interface) { setPushing(false); return; }
          interfaceId = result.interface.id;
        } else {
          // Idempotency precondition: ensure the interface list is loaded.
          await fetchInterfaces();
        }
        await importMultiTabTagTable(chosenTopics, { interfaceId, brokerUrl, preparedContext: prepared.preparedContext });
        await fetchInterfaces();
      } else {
        // Single-Sheet path — unchanged.
        if (!parsed || parsed.tags.length === 0) { setPushing(false); return; }
        await importTagTable({
          preparedContext: prepared.preparedContext,
          tags: parsed.tags,
          brokerUrl,
          topic,
          targetInterfaceId: target === '__new__' ? null : target,
        });
      }
      onClose();
    } catch (err) {
      setPushError(err instanceof Error ? err.message : 'Push to CONNECT failed.');
    }
    setPushing(false);
  }, [targetIsS7, isSew, sew, sewReceiveTopic, sewPublishTopic, sewReceiveEncoding, sewPublishEncoding,
      sewInterval, isMultiTab, multiTab, chosenTopics, parsed, brokerUrl, topic, target, onClose]);

  const canPush = !pushing && (
    targetIsS7
      ? !!parsed && parsed.tags.length > 0
      : isSew
        ? !!sew && sew.rows.length > 0
          && (sewOutCount === 0 || sewReceiveTopic.trim().length > 0)
          && (sewInCount === 0 || sewPublishTopic.trim().length > 0)
        : isMultiTab
          ? chosenTopics.length > 0
          : !!parsed && parsed.tags.length > 0 && topic.trim().length > 0
  );

  return (
    <>{creation.dialog}<RvDialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: 14 }}>
        <Upload sx={{ color: 'primary.main' }} />
        {fixedTarget
          ? `Import Tag Table → ${target} (${targetIsS7 ? 'S7' : 'MQTT'})`
          : (targetIsS7 ? 'Import S7 Tag Table → S7 Interface' : 'Import S7 Tag Table → Topic')}
      </DialogTitle>
      <DialogContent>
        {/* Target selector only for the global Import button — a per-interface
            import always targets that interface. */}
        {!fixedTarget && (
          <FormControl fullWidth size="small" sx={{ mt: 1, mb: 1.5 }}>
            <InputLabel id="import-target-label">Target</InputLabel>
            <Select
              labelId="import-target-label"
              value={target}
              label="Target"
              onChange={(e) => setTarget(e.target.value)}
            >
              <MenuItem value="__new__">New MQTT Interface</MenuItem>
              {mqttInterfaces.map(i => (
                <MenuItem key={i.id} value={i.id}>{i.id} (MQTT)</MenuItem>
              ))}
              {s7Interfaces.map(i => (
                <MenuItem key={i.id} value={i.id}>{i.id} (S7)</MenuItem>
              ))}
            </Select>
          </FormControl>
        )}

        {targetIsS7 && (
          <Typography sx={{ fontSize: 11, color: 'text.secondary', mb: 1.5 }}>
            Tags are imported directly onto the S7 interface. Direction follows the address
            area: %Q, %A, %M and DB addresses are read from the PLC; %I and %E are written
            to it. A direction carried by the imported tag itself wins over this.
          </Typography>
        )}

        {/* Broker URL — MQTT targets only. */}
        {!targetIsS7 && (
          <TextField
            fullWidth
            size="small"
            label="Broker URL"
            value={brokerUrl}
            onChange={(e) => setBrokerUrl(e.target.value)}
            placeholder="mqtt://localhost:1883"
            sx={{ mb: 1 }}
          />
        )}
        {/* SEW symbol table (plan-457): two Json topics — the station publishes on
            the receive topic, CONNECT publishes the PLC inputs on the other. */}
        {isSew && (
          <>
            <Typography sx={{ fontSize: 11, color: 'text.secondary', mb: 1 }}>
              Detected: SEW symbol table
            </Typography>
            <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
              <TextField
                size="small"
                label="Receive topic (PLC → WEB)"
                value={sewReceiveTopic}
                onChange={(e) => setSewReceiveTopic(e.target.value)}
                sx={{ flex: 1 }}
              />
              <FormControl size="small" sx={{ minWidth: 120 }}>
                <InputLabel id="sew-receive-encoding-label">Encoding</InputLabel>
                <Select
                  labelId="sew-receive-encoding-label"
                  value={sewReceiveEncoding}
                  label="Encoding"
                  onChange={(e) => setSewReceiveEncoding(e.target.value as SewEncoding)}
                >
                  {MQTT_ENCODINGS.map(enc => <MenuItem key={enc} value={enc}>{enc}</MenuItem>)}
                </Select>
              </FormControl>
            </Box>
            <Box sx={{ display: 'flex', gap: 1, mb: 1 }}>
              <TextField
                size="small"
                label="Publish topic (WEB → PLC)"
                value={sewPublishTopic}
                onChange={(e) => setSewPublishTopic(e.target.value)}
                sx={{ flex: 1 }}
              />
              <FormControl size="small" sx={{ minWidth: 120 }}>
                <InputLabel id="sew-publish-encoding-label">Encoding</InputLabel>
                <Select
                  labelId="sew-publish-encoding-label"
                  value={sewPublishEncoding}
                  label="Encoding"
                  onChange={(e) => setSewPublishEncoding(e.target.value as SewEncoding)}
                >
                  {MQTT_ENCODINGS.map(enc => <MenuItem key={enc} value={enc}>{enc}</MenuItem>)}
                </Select>
              </FormControl>
            </Box>
            <TextField
              size="small"
              type="number"
              label="Publish interval (ms)"
              value={sewInterval}
              onChange={(e) => setSewInterval(e.target.value)}
              sx={{ mb: 1.5, width: 180 }}
            />
            <Typography sx={{ fontSize: 11, color: 'text.secondary', mb: 1 }}>
              {sewOutCount} PLC_OUT signals · {sewInCount} PLC_IN signals ·{' '}
              <Box component="span" sx={{ color: sew!.errors.length > 0 ? ISA_RED : 'text.secondary' }}>
                {sew!.errors.length} errors
              </Box>
            </Typography>
            {sew!.errors.length > 0 && (
              <Box className={RV_SCROLL_CLASS} sx={{ maxHeight: 80, overflow: 'auto', mb: 1 }}>
                {sew!.errors.map((e, idx) => (
                  <Typography key={idx} sx={{ fontSize: 9, color: ISA_RED, fontFamily: 'monospace' }}>
                    Row {e.line}: {e.reason}
                  </Typography>
                ))}
              </Box>
            )}
          </>
        )}

        {/* Single-Sheet (csv): a single explicit topic with broker discovery — MQTT only. */}
        {!targetIsS7 && !isMultiTab && !isSew && (
          <>
            <TextField
              fullWidth
              size="small"
              label="Topic"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="rv/plc/process-image/raw"
              sx={{ mb: 1.5 }}
              InputProps={{
                endAdornment: (
                  <InputAdornment position="end">
                    <Tooltip title={target === '__new__'
                      ? 'Select an existing MQTT interface to browse topics'
                      : 'Browse topics on the broker (MQTT discovery)'}>
                      <span>
                        <IconButton
                          size="small"
                          edge="end"
                          disabled={target === '__new__' || browsing}
                          onClick={(e) => handleBrowseTopics(e.currentTarget)}
                        >
                          {browsing ? <CircularProgress size={16} /> : <Search sx={{ fontSize: 16 }} />}
                        </IconButton>
                      </span>
                    </Tooltip>
                  </InputAdornment>
                ),
              }}
            />
            <Menu
              anchorEl={topicMenuAnchor}
              open={!!topicMenuAnchor}
              onClose={() => setTopicMenuAnchor(null)}
              slotProps={{ paper: { sx: { maxHeight: 320 } } }}
            >
              {discoveredTopics.length === 0 && (
                <MenuItem disabled sx={{ fontSize: 12 }}>No topics discovered</MenuItem>
              )}
              {discoveredTopics.map(t => (
                <MenuItem
                  key={t}
                  selected={t === topic}
                  onClick={() => { setTopic(t); setTopicMenuAnchor(null); }}
                  sx={{ fontSize: 12 }}
                >
                  {t}
                </MenuItem>
              ))}
            </Menu>
          </>
        )}

        {/* Multi-Tab (xlsx): pattern filter, force-output, optional prefix. */}
        {isMultiTab && (
          <>
            <TextField
              fullWidth
              size="small"
              label="Tab filter (pattern)"
              value={sheetPattern}
              onChange={(e) => setSheetPattern(e.target.value)}
              placeholder="Data_Q*  (empty = all tabs)"
              sx={{ mb: 1 }}
            />
            <FormControlLabel
              control={
                <Checkbox
                  size="small"
                  checked={forceAllAsOutput}
                  onChange={(e) => setForceAllAsOutput(e.target.checked)}
                />
              }
              label={<Typography sx={{ fontSize: 12 }}>Treat all signals as PLC Output (incl. %I)</Typography>}
              sx={{ mb: 0.5, ml: 0, display: 'flex', alignItems: 'center' }}
            />
            <TextField
              fullWidth
              size="small"
              label="Topic prefix (optional)"
              value={topicPrefix}
              onChange={(e) => setTopicPrefix(e.target.value)}
              placeholder="rv/plc/"
              sx={{ mb: 1.5 }}
            />
          </>
        )}

        {/* Re-open the previously imported file (Chromium FS Access only). */}
        {lastHandleName && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
            <Typography sx={{ fontSize: 11, color: 'text.secondary', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              Last: {lastHandleName}
            </Typography>
            <Button
              variant="outlined"
              size="small"
              startIcon={<Article sx={{ fontSize: 14 }} />}
              onClick={handleReopenLast}
              sx={{ textTransform: 'none', flexShrink: 0 }}
            >
              Re-open
            </Button>
          </Box>
        )}

        <Button
          variant="outlined"
          size="small"
          startIcon={<Upload sx={{ fontSize: 14 }} />}
          onClick={handlePickFile}
          sx={{ textTransform: 'none', mb: 1 }}
        >
          Choose file (.xlsx / .csv / .sdf)
        </Button>
        {fileName && (
          <Typography sx={{ fontSize: 10, color: 'text.secondary', mb: 1 }}>
            {fileName}
          </Typography>
        )}
        {reopenNote && (
          <Typography sx={{ fontSize: 10, color: ISA_AMBER, mb: 1 }}>
            {reopenNote}
          </Typography>
        )}

        {parseError && (
          <Typography sx={{ fontSize: 11, color: ISA_RED, mb: 1 }}>
            {parseError}
          </Typography>
        )}

        {/* Preview */}
        {parsed && (
          <Box sx={{ border: '1px solid rgba(255,255,255,0.08)', borderRadius: 1, p: 1 }}>
            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', mb: 0.5 }}>
              <Typography sx={{ fontSize: 11, color: 'text.primary' }}>
                {parsed.tags.length} Tags
              </Typography>
              <Typography sx={{ fontSize: 11, color: parsed.warnings.length > 0 ? ISA_RED : 'text.secondary' }}>
                · {parsed.warnings.length} Errors
              </Typography>
              <Typography sx={{ fontSize: 11, color: parsed.overlaps.length > 0 ? ISA_AMBER : 'text.secondary' }}>
                · {parsed.overlaps.length} Overlaps
              </Typography>
            </Box>

            {parsed.warnings.length > 0 && (
              <Box className={RV_SCROLL_CLASS} sx={{ maxHeight: 80, overflow: 'auto', mb: 0.5 }}>
                {parsed.warnings.map((w, idx) => (
                  <Typography key={idx} sx={{ fontSize: 9, color: ISA_RED, fontFamily: 'monospace' }}>
                    {w}
                  </Typography>
                ))}
              </Box>
            )}

            {parsed.overlaps.length > 0 && (
              <Box className={RV_SCROLL_CLASS} sx={{ maxHeight: 80, overflow: 'auto', mb: 0.5 }}>
                {parsed.overlaps.map((o, idx) => (
                  <Typography key={idx} sx={{ fontSize: 9, color: ISA_AMBER, fontFamily: 'monospace' }}>
                    {o}
                  </Typography>
                ))}
              </Box>
            )}

            <Box className={RV_SCROLL_CLASS} sx={{ maxHeight: 160, overflow: 'auto' }}>
              {parsed.tags.slice(0, 200).map((t, idx) => (
                <Box key={t.name + idx} sx={{ display: 'flex', alignItems: 'center', gap: 0.5, py: 0.1 }}>
                  <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.85)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t.name}
                  </Typography>
                  <Chip label={t.dataType} size="small" sx={{ fontSize: 9, height: 16, '& .MuiChip-label': { px: 0.5 } }} />
                  <Typography sx={{ fontSize: 9, color: 'rgba(255,255,255,0.4)', fontFamily: 'monospace', minWidth: 56, textAlign: 'right' }}>
                    {t.address}
                  </Typography>
                </Box>
              ))}
              {parsed.tags.length > 200 && (
                <Typography sx={{ fontSize: 9, color: 'rgba(255,255,255,0.3)', textAlign: 'center', py: 0.5 }}>
                  … {parsed.tags.length - 200} more
                </Typography>
              )}
            </Box>
          </Box>
        )}

        {/* Multi-Tab Preview: one topic per matching tab, ignored tabs, warnings. */}
        {multiTab && (
          <Box sx={{ border: '1px solid rgba(255,255,255,0.08)', borderRadius: 1, p: 1 }}>
            <Box sx={{ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center', mb: 0.5 }}>
              <Typography sx={{ fontSize: 11, color: 'text.primary' }}>
                {chosenTopics.length}/{multiTab.topics.length} Topics
              </Typography>
              <Typography sx={{ fontSize: 11, color: 'text.secondary' }}>
                · {chosenSignalCount} Signals
              </Typography>
              <Typography sx={{ fontSize: 11, color: multiTab.warnings.length > 0 ? ISA_AMBER : 'text.secondary' }}>
                · {multiTab.warnings.length} Warnings
              </Typography>
              <Box sx={{ flex: 1 }} />
              {multiTab.topics.length > 0 && (
                <>
                  <Button
                    size="small"
                    startIcon={<SelectAll sx={{ fontSize: 12 }} />}
                    onClick={() => setSelectedSheets(new Set(multiTab.topics.map(t => t.sheetName)))}
                    sx={{ fontSize: 9, textTransform: 'none', minWidth: 0 }}
                  >
                    All
                  </Button>
                  <Button
                    size="small"
                    startIcon={<Deselect sx={{ fontSize: 12 }} />}
                    onClick={() => setSelectedSheets(new Set())}
                    sx={{ fontSize: 9, textTransform: 'none', minWidth: 0 }}
                  >
                    None
                  </Button>
                </>
              )}
            </Box>

            <Box className={RV_SCROLL_CLASS} sx={{ maxHeight: 160, overflow: 'auto', mb: 0.5 }}>
              {multiTab.topics.map((t) => (
                <Box
                  key={t.sheetName}
                  onClick={() => toggleSheet(t.sheetName)}
                  sx={{ display: 'flex', alignItems: 'center', gap: 0.5, py: 0.1, cursor: 'pointer', borderRadius: 0.5, '&:hover': { bgcolor: 'rgba(79,195,247,0.06)' } }}
                >
                  <Checkbox
                    size="small"
                    checked={selectedSheets.has(t.sheetName)}
                    onChange={() => toggleSheet(t.sheetName)}
                    onClick={(e) => e.stopPropagation()}
                    sx={{ p: 0.25, '& .MuiSvgIcon-root': { fontSize: 14 } }}
                  />
                  <Typography sx={{ fontSize: 10, color: selectedSheets.has(t.sheetName) ? 'rgba(255,255,255,0.85)' : 'rgba(255,255,255,0.4)', flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t.sheetName} → "{t.topic}"
                  </Typography>
                  <Typography sx={{ fontSize: 9, color: 'rgba(255,255,255,0.5)', fontFamily: 'monospace', minWidth: 70, textAlign: 'right' }}>
                    {t.signals.length} signals
                  </Typography>
                </Box>
              ))}
              {multiTab.topics.length === 0 && (
                <Typography sx={{ fontSize: 10, color: ISA_AMBER, py: 0.5 }}>
                  No tabs match the pattern.
                </Typography>
              )}
            </Box>

            {multiTab.ignoredSheets.length > 0 && (
              <Typography sx={{ fontSize: 9, color: 'rgba(255,255,255,0.4)', fontFamily: 'monospace', mb: 0.5 }}>
                ignored: {multiTab.ignoredSheets.join(', ')}
              </Typography>
            )}

            {(multiTab.warnings.length > 0 || multiTab.topics.some(t => t.warnings.length > 0)) && (
              <Box className={RV_SCROLL_CLASS} sx={{ maxHeight: 80, overflow: 'auto' }}>
                {multiTab.warnings.map((w, idx) => (
                  <Typography key={`g${idx}`} sx={{ fontSize: 9, color: ISA_AMBER, fontFamily: 'monospace' }}>
                    {w}
                  </Typography>
                ))}
                {multiTab.topics.flatMap(t => t.warnings.map((w, idx) => (
                  <Typography key={`${t.sheetName}-${idx}`} sx={{ fontSize: 9, color: ISA_AMBER, fontFamily: 'monospace' }}>
                    [{t.sheetName}] {w}
                  </Typography>
                )))}
              </Box>
            )}
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} sx={{ textTransform: 'none' }}>Cancel</Button>
        <Button
          variant="contained"
          onClick={handlePush}
          disabled={!canPush}
          sx={{ textTransform: 'none' }}
        >
          {pushing ? 'Pushing...' : 'Push to CONNECT'}
        </Button>
      </DialogActions>

      {/* F16: surface push failures (CONNECT offline / HTTP 4xx-5xx) — never silent. */}
      <Snackbar
        open={!!pushError}
        autoHideDuration={6000}
        onClose={() => setPushError(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert severity="error" variant="filled" onClose={() => setPushError(null)} sx={{ fontSize: 12 }}>
          {pushError}
        </Alert>
      </Snackbar>
    </RvDialog></>
  );
}
