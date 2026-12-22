// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { useState, useSyncExternalStore, useCallback, useMemo, useRef, useEffect } from 'react';
import { Box, Typography, Button, Chip, Checkbox, CircularProgress, TextField, IconButton, DialogContent, DialogActions } from '@mui/material';
import { Add, SelectAll, Deselect, ExpandMore, ChevronRight } from '@mui/icons-material';
import { useViewer } from '../../../hooks/use-viewer';
import { collectModelPlcSignals } from '../../import/rv-plc-automap';
import { FloatingPanel } from '../FloatingPanel';
import { RV_SCROLL_CLASS, FS, ICON_SIZE, INK_HIGH, INK_MID, WARN, ROW_HOVER, CODE_SX, NUMERIC_SX } from '../shared-sx';
import { subscribeConnectStore, getConnectSnapshot, _configTarget, _isConfigTarget } from '../connect-state';
import { discoveryNames, toggleSignalSelection, selectAllSignals, discoveredSignalKey, selectDiscoveredSignals } from '../connect-discovery-selection';
import { bindSelectedSignals, startDiscovery, searchSparkplugDiscovery, cancelDiscovery } from '../connect-signal-ops';
import type { DiscoveredSignal, SparkplugDiscoverySnapshot, SparkplugDiscoveryNode, SparkplugRebirthRequest, SparkplugRebirthResult } from '../connect-types';
import { useVirtualizer } from '@tanstack/react-virtual';
import { RvDialog } from '../RvDialog';
import { interfaceTypeLabel } from '../connect-panel-shared';
import { isSparkplugInterface } from '../connect-interface-kind';
import { requestSparkplugRebirth, sparkplugAllowsRebirth } from '../connect-sparkplug';
import { getLicenseSnapshot, subscribeLicenseStore } from '../license-store';
import { signalBudgetGate, interfaceSignals } from './connect-panel-parts';

export type BrowseRow =
  | { kind: 'header'; key: string; label: string; depth: number; signals?: DiscoveredSignal[]; node?: SparkplugDiscoveryNode }
  | { kind: 'signal'; key: string; sig: DiscoveredSignal; depth: number };

interface BrowseTarget {
  gateway: ReturnType<typeof _configTarget>;
  interfaceId: string | null;
  open: boolean;
}

/** One folder level of a container's `browsePath` tree. */
interface BrowseFolder {
  name: string;
  /** Full path from the container root to this folder — part of the header's key. */
  path: string;
  signals: DiscoveredSignal[];
  folders: Map<string, BrowseFolder>;
}

const byBrowsePath = (a: DiscoveredSignal, b: DiscoveredSignal) =>
  a.browsePath.localeCompare(b.browsePath) || a.protocolAddress.localeCompare(b.protocolAddress);

/**
 * Emit a folder: its own signals first, then its sub-folders by name. A folder chain without own
 * signals and with one sub-folder collapses into one header (`G/N/D`), so the usual
 * Group/Node/Device prefix stays one line.
 */
function emitFolder(node: BrowseFolder, topic: string, depth: number, out: BrowseRow[]): void {
  for (const s of [...node.signals].sort(byBrowsePath)) {
    out.push({ kind: 'signal', key: discoveredSignalKey(s), sig: s, depth: depth + 1 });
  }
  const children = [...node.folders.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const child of children) {
    let folder: BrowseFolder = child;
    let label = folder.name;
    while (folder.signals.length === 0 && folder.folders.size === 1) {
      const only: BrowseFolder | undefined = folder.folders.values().next().value;
      if (!only) break;
      folder = only;
      label += `/${folder.name}`;
    }
    out.push({ kind: 'header', key: `path\u0000${topic}\u0000${folder.path}`, label, depth: depth + 1 });
    emitFolder(folder, topic, depth + 1, out);
  }
}

/**
 * Rows of the browse list. Signals without a topic container stay the flat list they always were.
 * Signals of a topic container (plan-2595, Sparkplug B) are shown as a tree: the container, then
 * the folder levels of their `browsePath` (Group/Node/Device, nested metric folders), then the
 * metric rows. Every folder appears exactly once, keyed by container + its full path (review P4:
 * direct and nested metrics of one device mixed gave the device header twice), and the order does
 * not depend on the order discovery reported the signals in.
 */
export function browseRows(signals: readonly DiscoveredSignal[]): BrowseRow[] {
  const flat: BrowseRow[] = [];
  const byTopic = new Map<string, BrowseFolder>();
  for (const s of signals) {
    if (!s.topic) { flat.push({ kind: 'signal', key: discoveredSignalKey(s), sig: s, depth: 0 }); continue; }
    let root: BrowseFolder | undefined = byTopic.get(s.topic);
    if (!root) { root = { name: '', path: '', signals: [], folders: new Map() }; byTopic.set(s.topic, root); }
    let node: BrowseFolder = root;
    const segments = s.browsePath.split('/').filter(seg => seg.length > 0);
    segments.pop(); // the metric itself
    for (const seg of segments) {
      let next: BrowseFolder | undefined = node.folders.get(seg);
      if (!next) {
        next = { name: seg, path: node.path ? `${node.path}/${seg}` : seg, signals: [], folders: new Map() };
        node.folders.set(seg, next);
      }
      node = next;
    }
    node.signals.push(s);
  }
  const out: BrowseRow[] = [...flat];
  for (const [topic, root] of [...byTopic.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    out.push({ kind: 'header', key: `topic\u0000${topic}`, label: topic, depth: 0 });
    emitFolder(root, topic, 0, out);
  }
  return out;
}


export type SparkplugBrowseRow =
  | { kind: 'header'; key: string; label: string; depth: number; signals: DiscoveredSignal[]; node?: SparkplugDiscoveryNode }
  | { kind: 'signal'; key: string; sig: DiscoveredSignal; depth: number };

interface SparkplugFolder {
  key: string;
  label: string;
  depth: number;
  signals: DiscoveredSignal[];
  own: DiscoveredSignal[];
  children: Map<string, SparkplugFolder>;
  node?: SparkplugDiscoveryNode;
}

/** Selection clones retain the same discovery data. Reuse it so checkbox changes keep the tree and measurements. */
export function discoverySignalStructure(previous: readonly DiscoveredSignal[], current: readonly DiscoveredSignal[]): readonly DiscoveredSignal[] {
  return previous.length === current.length && current.every((signal, index) => {
    const before = previous[index];
    if (signal === before) return true;
    const keys = Object.keys(signal).filter(key => key !== 'selected') as (keyof DiscoveredSignal)[];
    return keys.length === Object.keys(before).filter(key => key !== 'selected').length
      && keys.every(key => signal[key] === before[key]);
  }) ? previous : current;
}

type SparkplugSegment = { kind: 'group' | 'edge' | 'device' | 'node-metrics' | 'metric-folder'; label: string };

const nodePath = (group: string, edge: string, device?: string | null): SparkplugSegment[] => [
  { kind: 'group', label: group }, { kind: 'edge', label: edge },
  ...(device && device !== '-' ? [{ kind: 'device' as const, label: device }] : []),
];

/** Build and sort only when discovery data changes, independently of selection and expansion. */
function sparkplugBrowseTree(signals: readonly DiscoveredSignal[], snapshot: SparkplugDiscoverySnapshot): Map<string, SparkplugFolder> {
  const roots = new Map<string, SparkplugFolder>();
  const branch = (path: SparkplugSegment[], node?: SparkplugDiscoveryNode) => {
    let children = roots;
    const ancestors: SparkplugFolder[] = [];
    for (let depth = 0; depth < path.length; depth++) {
      const { label } = path[depth];
      const key = JSON.stringify(path.slice(0, depth + 1));
      let folder = children.get(key);
      if (!folder) {
        folder = { key, label, depth, signals: [], own: [], children: new Map() };
        children.set(key, folder);
      }
      ancestors.push(folder);
      children = folder.children;
    }
    if (node) ancestors[ancestors.length - 1].node = node;
    return ancestors;
  };
  for (const node of snapshot.nodes) {
    branch(nodePath(node.group, node.edge, node.device), node);
  }
  for (const sig of signals) {
    const [group, edge, device, ...metric] = sig.protocolAddress.split('/');
    const path: SparkplugSegment[] = [...nodePath(group, edge, device),
      ...(device === '-' ? [{ kind: 'node-metrics' as const, label: 'Node metrics' }] : []),
      ...metric.slice(0, -1).map(label => ({ kind: 'metric-folder' as const, label }))];
    const ancestors = branch(path);
    for (const folder of ancestors) folder.signals.push(sig);
    ancestors[ancestors.length - 1].own.push(sig);
  }
  const sort = (children: Map<string, SparkplugFolder>): Map<string, SparkplugFolder> => new Map(
    [...children.entries()].sort(([, a], [, b]) => a.label.localeCompare(b.label)).map(([key, folder]) => {
      folder.own.sort(byBrowsePath);
      folder.children = sort(folder.children);
      return [key, folder] as const;
    }));
  return sort(roots);
}

function sparkplugTreeRows(roots: Map<string, SparkplugFolder>, expanded: ReadonlySet<string>, search: string): SparkplugBrowseRow[] {
  const query = search.trim().toLowerCase();
  const matches = (signal: DiscoveredSignal) => `${signal.protocolAddress} ${signal.browsePath}`.toLowerCase().includes(query);
  const matchingNodeFolders = new Set<string>();
  const findNodes = (children: Map<string, SparkplugFolder>, ancestors: string[]) => {
    for (const folder of children.values()) {
      const path = [...ancestors, folder.key];
      if (folder.node && `${folder.node.group}/${folder.node.edge}/${folder.node.device ?? ''}`.toLowerCase().includes(query)) {
        for (const key of path) matchingNodeFolders.add(key);
      }
      findNodes(folder.children, path);
    }
  };
  if (query) findNodes(roots, []);
  const rows: SparkplugBrowseRow[] = [];
  const emit = (children: Map<string, SparkplugFolder>) => {
    for (const folder of children.values()) {
      const signals = query ? folder.signals.filter(matches) : folder.signals;
      if (query && !signals.length && !matchingNodeFolders.has(folder.key)) continue;
      rows.push({ kind: 'header', key: folder.key, label: folder.label, depth: folder.depth, signals, node: folder.node });
      // Groups and edges start open; device and metric folders start collapsed.
      const open = query || (folder.depth < 2 ? !expanded.has(folder.key) : expanded.has(folder.key));
      if (!open) continue;
      for (const sig of folder.own) if (!query || matches(sig)) rows.push({ kind: 'signal', key: discoveredSignalKey(sig), sig, depth: folder.depth + 1 });
      emit(folder.children);
    }
  };
  emit(roots);
  return rows;
}

/** Group > edge > device > metric folders. Search sees every path, regardless of collapse. */
export function sparkplugBrowseRows(
  signals: readonly DiscoveredSignal[], snapshot: SparkplugDiscoverySnapshot,
  expanded: ReadonlySet<string> = new Set(), search = '',
): SparkplugBrowseRow[] {
  return sparkplugTreeRows(sparkplugBrowseTree(signals, snapshot), expanded, search);
}

/** Floating window showing discovery snapshots, including remembered names while live browse runs. */
export function BrowseWindow({ open, onClose, initialGroupFilter }: { open: boolean; onClose: () => void; initialGroupFilter?: string }) {
  const viewer = useViewer();
  const snap = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const licenseSnap = useSyncExternalStore(subscribeLicenseStore, getLicenseSnapshot);
  const iface = snap.interfaces.find(i => i.id === snap.activeInterfaceId) ?? null;
  const sparkplug = !!snap.discoverySparkplug || (!!iface && isSparkplugInterface(iface));
  const selectedKeys = useMemo(() => new Set(snap.discoveredSignals.filter(s => s.selected).map(discoveredSignalKey)), [snap.discoveredSignals]);
  const selectedCount = selectedKeys.size;
  const [addError, setAddError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [groupFilter, setGroupFilter] = useState('');
  const [edgeFilter, setEdgeFilter] = useState('');
  const [deviceFilter, setDeviceFilter] = useState('');
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [serverSearch, setServerSearch] = useState(false);
  const [confirmation, setConfirmation] = useState<{ target: BrowseTarget; afterAdd: boolean; edges: SparkplugRebirthRequest[] } | null>(null);
  const [workerResults, setWorkerResults] = useState<SparkplugRebirthResult[]>([]);
  const [now, setNow] = useState(Date.now());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastServerSearch = useRef('');
  const mounted = useRef(true);
  const targetRef = useRef<BrowseTarget>({ gateway: _configTarget(), interfaceId: snap.activeInterfaceId, open });
  if (!_isConfigTarget(targetRef.current.gateway) || targetRef.current.interfaceId !== snap.activeInterfaceId || targetRef.current.open !== open) {
    targetRef.current = { gateway: _configTarget(), interfaceId: snap.activeInterfaceId, open };
  }
  const target = targetRef.current;
  const isCurrent = (action: BrowseTarget) => mounted.current && action === targetRef.current && action.open
    && _isConfigTarget(action.gateway) && getConnectSnapshot().activeInterfaceId === action.interfaceId;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    if (!target.open || !target.interfaceId) return;
    return () => cancelDiscovery(target.interfaceId!, target.gateway);
  }, [target]);
  useEffect(() => {
    setSearch(''); setExpanded(new Set()); setServerSearch(false); setWorkerResults([]); setConfirmation(null); setAddError(null); setBusy(false);
    setGroupFilter(initialGroupFilter ?? iface?.mqtt?.sparkplugDefaults?.groupFilter ?? '');
    setEdgeFilter(''); setDeviceFilter('');
    lastServerSearch.current = JSON.stringify([iface?.mqtt?.sparkplugDefaults?.groupFilter ?? '', '', '', '']);
  }, [target, initialGroupFilter]); // Drafts and consent belong to one gateway connection, interface and scope.
  useEffect(() => {
    if (!open || !sparkplug) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [open, sparkplug]);

  const configuredNames = useMemo(() => new Set(snap.interfaces.flatMap(i => interfaceSignals(i).map(s => s.name))), [snap.interfaces]);
  const names = useMemo(() => discoveryNames(iface), [iface]);
  const structureRef = useRef<readonly DiscoveredSignal[]>([]);
  const signalData = useMemo(() => {
    structureRef.current = discoverySignalStructure(structureRef.current, snap.discoveredSignals);
    return structureRef.current;
  }, [snap.discoveredSignals]);
  const tree = useMemo(() => {
    if (!snap.discoverySparkplug) return null;
    const matchesScope = (group: string, edge: string, device?: string | null) => (!groupFilter || group === groupFilter)
      && (!edgeFilter || edge === edgeFilter) && (!deviceFilter || (device ?? '-') === deviceFilter);
    return sparkplugBrowseTree(signalData.filter(s => {
      const [group, edge, device] = s.protocolAddress.split('/');
      return matchesScope(group, edge, device);
    }), { ...snap.discoverySparkplug, nodes: snap.discoverySparkplug.nodes.filter(n => matchesScope(n.group, n.edge, n.device)) });
  }, [signalData, snap.discoverySparkplug, groupFilter, edgeFilter, deviceFilter]);
  const rows = useMemo<BrowseRow[]>(() => tree
    ? sparkplugTreeRows(tree, expanded, search)
    : browseRows(signalData.filter(s => !search || `${s.browsePath} ${s.protocolAddress}`.toLowerCase().includes(search.toLowerCase()))),
  [signalData, tree, expanded, search]);
  const gate = useMemo(() => signalBudgetGate(licenseSnap.status,
    snap.discoveredSignals.filter(s => s.selected).map(names.effective), configuredNames),
  [licenseSnap.status, snap.discoveredSignals, configuredNames, names]);
  const getRowKey = useCallback((index: number) => rows[index]?.key ?? index, [rows]);
  const estimateRowSize = useCallback((index: number) => {
    const row = rows[index];
    return row?.kind === 'signal' ? 52 : (row?.kind === 'header' && row.node ? 100 : 36);
  }, [rows]);
  const virtualizer = useVirtualizer({
    count: rows.length, getScrollElement: () => scrollRef.current,
    getItemKey: getRowKey,
    estimateSize: estimateRowSize,
    overscan: 8,
    initialRect: { width: 440, height: 300 },
  });

  useEffect(() => { virtualizer.measure(); }, [rows, virtualizer]);

  // Once a result was truncated, keep server search enabled even when a narrower result fits.
  useEffect(() => { if (snap.discoverySparkplug?.truncated) setServerSearch(true); }, [snap.discoverySparkplug?.truncated]);
  const serverQuery = JSON.stringify([groupFilter, edgeFilter, deviceFilter, serverSearch ? search : '']);
  useEffect(() => {
    if (!open || !sparkplug || !iface || serverQuery === lastServerSearch.current) return;
    const timer = setTimeout(() => {
      if (!isCurrent(target)) return;
      lastServerSearch.current = serverQuery;
      void searchSparkplugDiscovery(iface.id, { groupFilter, edgeFilter, deviceFilter, search });
    }, 350);
    return () => clearTimeout(timer);
  }, [open, sparkplug, serverQuery, search, groupFilter, edgeFilter, deviceFilter, iface?.id, target]);
  useEffect(() => { scrollRef.current?.scrollTo({ top: 0 }); }, [search, groupFilter, edgeFilter, deviceFilter]);

  const refresh = (rebirth?: SparkplugRebirthRequest[]) => iface && isCurrent(target)
    ? startDiscovery(iface.id, { groupFilter, edgeFilter, deviceFilter, search, rebirth }) : Promise.resolve();
  const send = async (afterAdd: boolean, edges: SparkplugRebirthRequest[], actionTarget = target) => {
    if (!iface || !isCurrent(actionTarget)) return;
    const id = iface.id;
    setBusy(true); setAddError(null);
    try {
      if (afterAdd) {
        const result = await requestSparkplugRebirth(id, edges);
        if (isCurrent(actionTarget)) setWorkerResults(result);
      }
      if (isCurrent(actionTarget)) await refresh(afterAdd ? undefined : edges);
    } catch (err) {
      if (isCurrent(actionTarget)) setAddError(err instanceof Error ? err.message : String(err));
    } finally { if (isCurrent(actionTarget)) setBusy(false); }
  };
  const ask = (node: SparkplugDiscoveryNode) => {
    if (!iface || !isCurrent(target)) return;
    const edge = { group: node.group, edge: node.edge, confirmed: false };
    if (sparkplugAllowsRebirth(iface, node.group, node.edge)) void send(false, [edge]);
    else setConfirmation({ target, afterAdd: false, edges: [{ ...edge, confirmed: true }] });
  };
  const handleAdd = useCallback(async () => {
    if (!iface || !selectedCount || busy || !isCurrent(target)) return;
    const id = iface.id;
    const edges = new Map<string, SparkplugRebirthRequest>();
    if (snap.discoverySparkplug) for (const s of snap.discoveredSignals.filter(s => s.selected)) {
      const [group, edge] = s.protocolAddress.split('/');
      edges.set(JSON.stringify([group, edge]), { group, edge, confirmed: false });
    }
    setBusy(true); setAddError(null);
    try {
      await bindSelectedSignals(id, collectModelPlcSignals(viewer));
      if (!isCurrent(target)) return;
      if (!edges.size) { onClose(); return; }
      const updated = getConnectSnapshot().interfaces.find(i => i.id === id) ?? iface;
      const automatic = [...edges.values()].filter(e => sparkplugAllowsRebirth(updated, e.group, e.edge));
      const manual = [...edges.values()].filter(e => !sparkplugAllowsRebirth(updated, e.group, e.edge));
      // Restore worker status/names after bind cleared the old discovery selection.
      void refresh();
      if (automatic.length && isCurrent(target)) {
        const result = await requestSparkplugRebirth(id, automatic);
        if (isCurrent(target)) setWorkerResults(result);
      }
      if (manual.length && isCurrent(target)) {
        setConfirmation({ target, afterAdd: true, edges: manual.map(e => ({ ...e, confirmed: true })) });
      }
    } catch (err) {
      if (isCurrent(target)) setAddError(err instanceof Error ? err.message : String(err));
    } finally { if (isCurrent(target)) setBusy(false); }
  }, [iface, selectedCount, busy, snap.discoverySparkplug, snap.discoveredSignals, viewer, onClose, groupFilter, edgeFilter, deviceFilter, search, target]);

  const snapshot = snap.discoverySparkplug;
  const snapshotTime = useRef({ snapshot, at: Date.now() });
  if (snapshotTime.current.snapshot !== snapshot) snapshotTime.current = { snapshot, at: Date.now() };
  const nodes = snapshot?.nodes ?? [];
  const edgeMetricCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const n of snapshot?.nodes ?? []) {
      const key = JSON.stringify([n.group, n.edge]);
      counts.set(key, (counts.get(key) ?? 0) + n.metrics.length);
    }
    return counts;
  }, [snapshot]);
  const dates = nodes.flatMap(n => n.namesUpdatedAt ? [Date.parse(n.namesUpdatedAt)] : []).filter(Number.isFinite);
  const age = dates.length ? Math.max(0, Math.floor((now - dates.reduce((a, b) => Math.min(a, b))) / 1000)) : null;
  const buttonSx = { fontSize: FS.label, textTransform: 'none' } as const;

  return (
    <FloatingPanel open={open} onClose={onClose}
      registeredWindow={{ panelId: 'connect-browse', target: snap.activeInterfaceId ?? undefined }}
      title={`Browse${iface ? ` — ${interfaceTypeLabel(iface)}` : ''}`} panelId="connect-browse" defaultWidth={600} defaultHeight={540}>
      <Box sx={{ p: 1, flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, flexShrink: 0 }}>
          <TextField size="small" label="Search metrics" value={search} onChange={e => setSearch(e.target.value)} sx={{ flex: 1 }} />
          {sparkplug && <TextField size="small" label="Group filter" value={groupFilter} onChange={e => setGroupFilter(e.target.value)} sx={{ flex: 1 }} />}
          {sparkplug && <TextField size="small" label="Edge filter" value={edgeFilter} onChange={e => setEdgeFilter(e.target.value)} sx={{ flex: 1 }} />}
          {sparkplug && <TextField size="small" label="Device filter" value={deviceFilter} onChange={e => setDeviceFilter(e.target.value)} sx={{ flex: 1 }} />}
          {sparkplug && <Button onClick={() => void refresh()} disabled={snap.discoveryLoading || busy} sx={buttonSx}>Browse</Button>}
        </Box>
        {snap.discoveryLoading && <Box sx={{ display: 'flex', gap: 1, alignItems: 'center' }}><CircularProgress size={ICON_SIZE.md} /><Typography sx={{ fontSize: FS.label, color: INK_MID }}>Loading discovery…</Typography></Box>}
        {snapshot && <Typography role="status" sx={{ fontSize: FS.label, color: INK_MID, ...NUMERIC_SX }}>
          {new Set(nodes.map(n => n.group)).size} groups · {new Set(nodes.map(n => JSON.stringify([n.group, n.edge]))).size} edge nodes · {nodes.filter(n => n.device).length} devices · {snap.discoveredSignals.length} metrics
          {age !== null ? ` · oldest names ${age} s ago` : ''} · Values are a snapshot
        </Typography>}
        {snapshot?.truncated && <Typography role="note" sx={{ fontSize: FS.label, color: WARN }}>Snapshot truncated at 20000 metrics. Search runs on CONNECT before the limit; narrow by group if needed.</Typography>}
        {(snap.discoveryNotes ?? []).map((note, i) => <Typography key={i} role="note" sx={{ fontSize: FS.label, color: WARN }}>{note}</Typography>)}
        {workerResults.map(r => <Typography key={JSON.stringify([r.group, r.edge])} role="status" sx={{ fontSize: FS.label, color: INK_MID }}>
          {r.edge}: {r.answeredAfterMs != null ? `BIRTH received after ${(r.answeredAfterMs / 1000).toFixed(1)} s.`
            : r.sentAt ? 'Resend requested; waiting for BIRTH.'
              : r.slotWaitMs > 0 ? `Retry in ${Math.ceil(r.slotWaitMs / 1000)} s`
                : 'Resend failed.'}
          {r.answeredAfterMs == null && r.note ? ` ${r.note}` : ''}
        </Typography>)}
        <Box sx={{ display: 'flex', gap: 0.5, flexShrink: 0 }}>
          <Button size="small" startIcon={<SelectAll sx={{ fontSize: ICON_SIZE.sm }} />} onClick={() => selectAllSignals(true)} sx={buttonSx}>All</Button>
          <Button size="small" startIcon={<Deselect sx={{ fontSize: ICON_SIZE.sm }} />} onClick={() => selectAllSignals(false)} sx={buttonSx}>None</Button>
        </Box>
        {!snap.discoveryLoading && rows.length === 0 && <Typography sx={{ fontSize: FS.body, color: INK_MID }}>No signals discovered — check the group filter and broker subscription rights.</Typography>}
        <Box ref={scrollRef} className={RV_SCROLL_CLASS} sx={{ flex: 1, minHeight: 0, overflow: 'auto', position: 'relative' }}>
          <Box sx={{ height: virtualizer.getTotalSize(), position: 'relative', width: '100%' }}>
            {virtualizer.getVirtualItems().map(v => {
              const row = rows[v.index];
              if (!row) return null;
              const node = row.kind === 'header' ? row.node : undefined;
              const metricCount = node?.device ? node.metrics.length : edgeMetricCounts.get(JSON.stringify([node?.group, node?.edge])) ?? 0;
              const members = row.kind === 'header' ? row.signals?.filter(s => s.suggestedName !== '') : undefined;
              const count = members?.filter(s => selectedKeys.has(discoveredSignalKey(s))).length ?? 0;
              const expandedRow = search || (row.depth < 2 ? !expanded.has(row.key) : expanded.has(row.key));
              const remaining = Math.max(0, (node?.rebirth.slotWaitMs ?? 0) - Math.max(0, now - snapshotTime.current.at));
              return <Box key={row.key} data-index={v.index} ref={virtualizer.measureElement} data-browse-row={row.kind}
                sx={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${v.start}px)`, pl: row.depth * 1.5, py: 0.25, '&:hover': { bgcolor: ROW_HOVER } }}>
                {row.kind === 'header' ? <>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                    {members && <IconButton size="small" aria-label={`${expandedRow ? 'Collapse' : 'Expand'} ${row.label}`} aria-expanded={!!expandedRow}
                      onClick={() => setExpanded(prev => { const next = new Set(prev); if (next.has(row.key)) next.delete(row.key); else next.add(row.key); return next; })}>
                      {expandedRow ? <ExpandMore sx={{ fontSize: ICON_SIZE.md }} /> : <ChevronRight sx={{ fontSize: ICON_SIZE.md }} />}
                    </IconButton>}
                    {members && <Checkbox size="small" checked={!!members.length && count === members.length} indeterminate={count > 0 && count < members.length} disabled={!members.length}
                      inputProps={{ 'aria-label': `Select folder ${row.label}` }} onChange={() => selectDiscoveredSignals(new Set(members.map(discoveredSignalKey)), count !== members.length)} />}
                    <Typography sx={{ fontSize: FS.body, color: INK_HIGH, overflowWrap: 'anywhere' }}>{row.label}</Typography>
                    {members && <Typography sx={{ fontSize: FS.label, color: INK_MID }}>{members.length} metrics</Typography>}
                  </Box>
                  {node && <Box sx={{ pl: 1, pb: 0.5 }}>
                    <Typography sx={{ fontSize: FS.label, color: INK_MID }}>{node.status}</Typography>
                    {node.rebirth.answeredAfterMs != null && <Typography sx={{ fontSize: FS.label, color: INK_MID, ...NUMERIC_SX }}>{node.edge} answered after {(node.rebirth.answeredAfterMs / 1000).toFixed(1)} s · {metricCount} metrics</Typography>}
                    {node.rebirth.sentAt && node.rebirth.answeredAfterMs == null && !snap.discoveryLoading && <Typography sx={{ fontSize: FS.label, color: WARN }}>No answer from {node.edge} in 20 s — check publish rights on spBv1.0/{node.group}/NCMD/#</Typography>}
                    {node.rebirth.note && <Typography sx={{ fontSize: FS.label, color: WARN }}>{node.rebirth.note}</Typography>}
                    {!node.birthThisSession && <Button size="small" disabled={remaining > 0} aria-disabled={busy || snap.discoveryLoading || remaining > 0}
                      onClick={() => { if (!busy && !snap.discoveryLoading && remaining <= 0) ask(node); }} sx={buttonSx}>Ask to resend</Button>}
                    {remaining > 0 && <Typography sx={{ fontSize: FS.label, color: INK_MID, ...NUMERIC_SX }}>Retry in {Math.ceil(remaining / 1000)} s</Typography>}
                  </Box>}
                </> : <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                  <Checkbox size="small" disabled={row.sig.suggestedName === ''} checked={selectedKeys.has(row.key)} onChange={() => toggleSignalSelection(row.key)}
                    inputProps={{ 'aria-label': `Select ${row.sig.displayName}${row.sig.topic ? ` (${row.sig.topic})` : ''}` }} />
                  <Box sx={{ flex: 1, minWidth: 0 }}>
                    <Typography sx={{ fontSize: FS.body, color: INK_HIGH }}>{sparkplug ? row.sig.protocolAddress.split('/').at(-1) : row.sig.displayName}</Typography>
                    <Typography sx={{ fontSize: FS.label, color: INK_MID, ...CODE_SX, overflowWrap: 'anywhere' }}>{row.sig.protocolAddress}</Typography>
                    <Typography sx={{ fontSize: FS.label, color: INK_MID, overflowWrap: 'anywhere' }}>
                      {names.bound(row.sig) ? `Already bound as ${names.bound(row.sig)}`
                        : row.sig.suggestedName === '' ? 'Only via mapping' : `Symbol · ${names.effective(row.sig)}`}
                    </Typography>
                  </Box>
                  <Chip label={row.sig.dataType} size="small" sx={{ fontSize: FS.label }} />
                  <Typography sx={{ fontSize: FS.label, color: INK_MID, ...NUMERIC_SX }}>{row.sig.currentValue == null ? '—' : String(row.sig.currentValue)}</Typography>
                </Box>}
              </Box>;
            })}
          </Box>
        </Box>
        {gate.overBudget && <Typography sx={{ fontSize: FS.label, color: WARN }}>Signal limit: {gate.newSignals} new signals selected, only {gate.free} of {gate.limit} free. Deselect {gate.newSignals - (gate.free ?? 0)} or activate a license.</Typography>}
        {addError && <Typography role="alert" sx={{ fontSize: FS.label, color: WARN }}>{addError}</Typography>}
        <Button variant="contained" size="small" startIcon={<Add sx={{ fontSize: ICON_SIZE.md }} />} onClick={handleAdd} disabled={!selectedCount || gate.overBudget || busy || snap.discoveryLoading} sx={{ ...buttonSx, flexShrink: 0 }}>Add to signals ({selectedCount})</Button>
      </Box>
      {confirmation && isCurrent(confirmation.target) && <RvDialog open onClose={() => setConfirmation(null)} title={confirmation.afterAdd
        ? `Signals added. Ask ${confirmation.edges.map(e => e.edge).join(', ')} once to resend so values start?`
        : `Ask "${confirmation.edges[0].edge}" to resend its metric list?`} maxWidth="sm" fullWidth>
        <DialogContent><Typography sx={{ fontSize: FS.body }}>This publishes one Sparkplug Rebirth command (NCMD) per edge node to the broker. The edge node then republishes all names. No value is written to any PLC.</Typography></DialogContent>
        <DialogActions>
          <Button onClick={() => setConfirmation(null)} sx={buttonSx}>Cancel</Button>
          <Button variant="contained" onClick={() => { const action = confirmation; setConfirmation(null); void send(action.afterAdd, action.edges, action.target); }} sx={buttonSx}>Ask once</Button>
        </DialogActions>
      </RvDialog>}
    </FloatingPanel>
  );
}
