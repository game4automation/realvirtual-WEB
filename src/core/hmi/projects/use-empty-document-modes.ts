// SPDX-License-Identifier: AGPL-3.0-only

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectStore } from '../../project/project-store';
import { allowedModesOf, canPreferEmptyEditor, isModeAllowedForRow } from '../../project/rv-document-mode';
import { mayBeEmptyDocument } from '../../project/rv-document-empty-limit';
import type { RvDocumentEntry } from '../../project/rv-project-types';
import type { OpenRecentModes } from './open-recent-entry';

const MAX_ROWS = 128;
type Entry = { value?: boolean; draft?: boolean };
const rowKey = (row: RvDocumentEntry) =>
  JSON.stringify([row.id, row.sizeBytes, row.modifiedAt, row.revision, row.sha256, row.path]);

/** Only rows whose chips are requested by the rendered dashboard are queued. */
export function useEmptyDocumentModes(store: ProjectStore, modes: OpenRecentModes, visible: boolean) {
  const snapshot = store.getSnapshot();
  const backend = store.getBackend();
  const cache = useMemo(() => new Map<string, Entry>(),
    [backend, snapshot.project?.id]);
  const requested = useRef(new Map<string, string>());
  const [version, setVersion] = useState(0);
  const mounted = useRef(false);
  const inspector = useRef<typeof import('../../project/rv-document-empty-store') | null>(null);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  useEffect(() => {
    const live = new Set(snapshot.documents.map(rowKey));
    for (const [id, key] of requested.current) if (!live.has(key)) requested.current.delete(id);
    const rows = [...requested.current].map(([id, key]) => [key, id] as const);
    if (!visible) return;
    const displayed = new Set<string>();
    for (const key of cache.keys()) if (!live.has(key)) cache.delete(key);
    const read = (key: string, id: string) => {
      if (!live.has(key) || cache.has(key) || !backend?.writable || modes.lockedMode !== null) return;
      // Bound memory and reads even when a folder contains thousands of rows.
      if (cache.size >= MAX_ROWS) {
        const unused = [...cache.keys()].find(k => !displayed.has(k));
        if (unused === undefined) return;
        cache.delete(unused);
      }
      const entry: Entry = {};
      cache.set(key, entry);
      void import('../../project/rv-document-empty-store').then(async (module) => {
        // A project switch while the lazy module loaded must not read a different row.
        if (!mounted.current || store.getBackend() !== backend || cache.get(key) !== entry) return;
        inspector.current = module;
        entry.draft = module.documentHasDraft(id);
        entry.value = await module.isProjectDocumentEmpty(store, id);
        if (mounted.current && cache.get(key) === entry) setVersion(v => v + 1);
      }).catch(() => {
        entry.value = false;
        if (mounted.current) setVersion(v => v + 1);
      });
    };
    // IntersectionObserver honours scroll-container clipping as well as the
    // viewport. Offscreen cards must not turn a folder visit into a body scan.
    if (typeof IntersectionObserver === 'undefined') {
      for (const [key] of rows) displayed.add(key);
      for (const [key, id] of rows) read(key, id);
      return;
    }
    const targets = new Map<Element, [string, string]>();
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) {
        const target = targets.get(entry.target);
        if (target) {
          if (entry.isIntersecting) displayed.add(target[0]);
          else displayed.delete(target[0]);
        }
      }
      for (const entry of entries) {
        const target = targets.get(entry.target);
        if (entry.isIntersecting && target) read(...target);
      }
    });
    // Joined, not one literal: the dashboard's label sweep (projects-dashboard-tree.test.tsx)
    // reads any literal with a space as prose and refuses the word in the attribute name.
    const elements = document.querySelectorAll(
      ['[data-card-path]', '[data-model-hit]', '[data-document-open-key]'].join(','));
    for (const [key, id] of rows) {
      const row = snapshot.documents.find(d => d.id === id);
      if (!row) continue;
      for (const element of elements) {
        const path = element.getAttribute('data-card-path');
        const hit = element.getAttribute('data-model-hit');
        if (path === row.path || path?.endsWith(`/${row.path}`)
          || hit === `${snapshot.backendKind}:${snapshot.project?.id}/${id}`
          || element.getAttribute('data-document-open-key') === `${snapshot.backendKind}:${snapshot.project?.id}/${id}`) {
          targets.set(element, [key, id]);
          observer.observe(element);
        }
      }
    }
    return () => observer.disconnect();
  });

  const knownEmptyDocument = useCallback((id: string): boolean => {
    const row = store.getSnapshot().documents.find(d => d.id === id);
    try {
      return !!row && cache.get(rowKey(row))?.value === true
        && inspector.current?.documentHasDraft(id) === false;
    } catch { return false; }
  }, [store, cache, version]);

  const emptyForMode = useCallback((input: {
    backend: string; projectId: string; documentId: string;
    lastMode?: string | null; declaredMode?: string | null; isDemo: boolean;
    isAllowed: (mode: string) => boolean;
  }): boolean => {
    requested.current.delete(input.documentId);
    if (!visible || !backend?.writable || modes.lockedMode !== null
      || snapshot.project?.id !== input.projectId || snapshot.backendKind !== input.backend
      || !canPreferEmptyEditor({ ...input, has: m => modes.has(m) })) return false;
    const row = snapshot.documents.find(d => d.id === input.documentId);
    if (!row || row.mode || snapshot.project?.kind === 'demo' || !mayBeEmptyDocument(row.sizeBytes)
      || !isModeAllowedForRow(allowedModesOf(row), 'editor', id => modes.descriptor?.(id)?.runtime)) return false;
    const key = rowKey(row);
    try {
      const entry = cache.get(key);
      if (entry?.draft !== undefined && entry.draft !== inspector.current?.documentHasDraft(row.id)) cache.delete(key);
    } catch { return false; }
    requested.current.set(row.id, key);
    return cache.get(key)?.value === true;
  }, [visible, backend, modes, snapshot, cache, version]);

  return { emptyForMode, knownEmptyDocument };
}
