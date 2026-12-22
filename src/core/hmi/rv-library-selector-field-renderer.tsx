// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Box, Typography } from '@mui/material';
import { listHostedLibraryCandidates } from '../library/hosted-library-index';
import { LIBRARY_SELECTOR_SOURCE, LIBRARY_SELECTOR_PROVIDER, LIBRARY_SELECTOR_SOURCE_ID, librarySelectorConfig,
  librarySelectorOptions, librarySelectorSourceRefusal, type LibrarySelectorOptions } from '../library/library-selector-source';
import { subscribeLibrarySources } from '../library/library-source-registry';
import { isAssetSocket } from '../engine/rv-asset-socket';
import { commandRegistry } from './rv-command-registry';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { StringEditor } from './rv-field-editors';
import { PartSelectionList } from './PartSelectionList';

// Property rows share one subscribed state and one catalog/thumbnail query per node/config.
const stores = new WeakMap<object, Map<string, ReturnType<typeof createOptionsStore>>>();
const emptyStore = { subscribe: (_listener: () => void) => () => {}, snapshot: () => null };
function createOptionsStore(node: import('three').Object3D,
  viewer: FieldRendererProps['viewer'], config: { Source: string; Collection: string; Search: string }, release: () => void) {
  let options: LibrarySelectorOptions | null = null;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleanup: (() => void) | undefined;
  const listeners = new Set<() => void>();
  const publish = () => listeners.forEach(listener => listener());
  const load = () => {
    const current = ++generation;
    options = null; publish();
    if (isAssetSocket(node)) void librarySelectorOptions(node, config).then(result => {
      if (current === generation) { options = result; publish(); }
    });
  };
  const changed = () => {
    if (timer === undefined) timer = setTimeout(() => { timer = undefined; load(); }, 0);
  };
  return {
    snapshot: () => options,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      if (listeners.size === 1) {
        const off = [subscribeLibrarySources(changed), viewer?.on('socket-swap-completed', changed),
          viewer?.on('layout-content-added', changed), viewer?.on('layout-content-removed', changed),
          viewer?.on('component-field-changed', ({ componentType }) => {
            if (componentType === 'AssetReference' || componentType === 'AssetOverrides') changed();
          })];
        cleanup = () => off.forEach(unsubscribe => unsubscribe?.());
        load();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          cleanup?.(); clearTimeout(timer); timer = undefined; generation++; release();
        }
      };
    },
  };
}
function useOptions({ viewer, nodePath, data }: FieldRendererProps): LibrarySelectorOptions | null {
  const node = viewer?.registry?.getNodeExact(nodePath);
  let store: Pick<ReturnType<typeof createOptionsStore>, 'subscribe' | 'snapshot'> = emptyStore;
  if (node) {
    const authored = librarySelectorConfig(node);
    const config = { Source: String(data?.Source ?? authored?.Source ?? LIBRARY_SELECTOR_SOURCE),
      Collection: String(data?.Collection ?? authored?.Collection ?? ''), Search: String(data?.Search ?? authored?.Search ?? '') };
    const key = JSON.stringify(config);
    let entries = stores.get(node);
    if (!entries) { entries = new Map(); stores.set(node, entries); }
    let shared = entries.get(key);
    if (!shared) {
      const owned = entries;
      shared = createOptionsStore(node, viewer, config, () => owned.delete(key));
      entries.set(key, shared);
    }
    store = shared;
  }
  return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
}

export function LibrarySelectorSourceEditor(props: FieldRendererProps) {
  const [suggestions, setSuggestions] = useState([LIBRARY_SELECTOR_SOURCE]);
  useEffect(() => {
    let current = true;
    void listHostedLibraryCandidates().then(candidates => {
      if (current) setSuggestions([...new Set([LIBRARY_SELECTOR_SOURCE, ...candidates.flatMap(row => row.hint ? [row.hint] : [])])]);
    }).catch(() => { /* Keep the canonical suggestion when discovery is unavailable. */ });
    return () => { current = false; };
  }, []);
  const node = props.viewer?.registry?.getNodeExact(props.nodePath);
  return <StringEditor key={`${node?.uuid ?? props.nodePath}:Source`} value={String(props.value ?? LIBRARY_SELECTOR_SOURCE)}
    onChange={next => props.onEdit?.(next)} disabled={!props.onEdit} ariaLabel="Source" suggestions={suggestions}
    validate={librarySelectorSourceRefusal} />;
}

export function LibrarySelectorCollectionEditor(props: FieldRendererProps) {
  const options = useOptions(props);
  const value = String(props.value ?? '');
  return <StringEditor value={value} suggestions={options?.collections ?? []} placeholder="All collections"
    onChange={next => props.onEdit?.(next)} disabled={!props.onEdit} ariaLabel="Collection" />;
}

/** Search remains a normal authored property; choosing a part dispatches the socket command. */
export function LibrarySelectorSearchEditor(props: FieldRendererProps) {
  const options = useOptions(props);
  const [refusal, setRefusal] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const node = props.viewer?.registry?.getNodeExact(props.nodePath);
  const busyRef = useRef(false);
  const currentNode = useRef(node);
  currentNode.current = node;
  const address = node ? props.viewer?.registry?.getAddressForNode(node) : null;
  useEffect(() => { setRefusal(null); setBusy(false); busyRef.current = false; }, [props.viewer, node]);
  const choose = async (id: string) => {
    if (!props.onEdit || !address || busyRef.current) return;
    busyRef.current = true;
    setBusy(true); setRefusal(null);
    try {
      const result = await commandRegistry.execute('layout.socketReplace', { socketAddress: address, catalogId: id,
        providerId: LIBRARY_SELECTOR_PROVIDER, sourceId: LIBRARY_SELECTOR_SOURCE_ID }, { origin: 'ui', viewer: props.viewer ?? undefined });
      if (currentNode.current === node && !result.ok) setRefusal(result.reason);
    } finally { if (currentNode.current === node) { busyRef.current = false; setBusy(false); } }
  };
  return <Box sx={{ width: '100%' }}>
    <StringEditor key={`${node?.uuid ?? props.nodePath}:Search`} value={String(props.value ?? '')} onChange={next => props.onEdit?.(next)}
      disabled={!props.onEdit} ariaLabel="Search" />
    {!node || !isAssetSocket(node) ? <Typography role="alert">Library selector needs an AssetSocket</Typography>
      : !options || options.state === 'superseded' ? <Typography role="status">Loading parts…</Typography>
        : options.state !== 'ready' ? <Typography role="status">{options.state === 'unsupported'
          ? 'Library selector source is unsupported' : 'Online library unavailable. Check Settings > Model > Libraries.'}</Typography>
          : options.options.length === 0 ? <Typography role="status">No matching parts</Typography>
            : <PartSelectionList items={options.options} onChoose={id => void choose(id)} ariaLabel="Library parts"
              disabled={!props.onEdit || !address} busy={busy} />}
    {refusal && <Typography role="alert">{refusal}</Typography>}
  </Box>;
}

export function registerLibrarySelectorFieldRenderers(): void {
  fieldRendererRegistry.register({ componentType: 'LibrarySelector', fieldName: 'Source', component: LibrarySelectorSourceEditor, layout: 'value', standardEditor: 'string' });
  fieldRendererRegistry.register({ componentType: 'LibrarySelector', fieldName: 'Collection', component: LibrarySelectorCollectionEditor, layout: 'value', standardEditor: 'string' });
  fieldRendererRegistry.register({ componentType: 'LibrarySelector', fieldName: 'Search', component: LibrarySelectorSearchEditor, layout: 'value', standardEditor: 'string' });
}
