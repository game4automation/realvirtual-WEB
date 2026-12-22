// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * pdf-viewer-store.ts — Generic PDF viewer state management.
 *
 * Provides a module-level reactive store for opening/closing the fullscreen
 * PDF viewer overlay. Supports two source types:
 *   - 'url': direct URL (standalone PDFs)
 *   - 'blob': lazy extraction from an AASX ZIP file
 *
 * Any tooltip or panel can call openPdfViewer() to display a PDF.
 * PdfViewerBridge renders the DocViewerOverlay and is auto-registered
 * as a tooltip controller (rendered by App.tsx).
 */

import { useEffect, useSyncExternalStore } from 'react';
import { Box, Typography, CircularProgress, Modal } from '@mui/material';
import { extractAasEntryBlob } from '../../plugins/aas-link-parser';
import { asAasSource, getAasSourceByKey, getActiveAasSource, type AasSource } from '../aas/rv-aas-source';
import { lookupMirroredDocument, openMirroredDocument, pageOfUrl } from '../aas/rv-aas-document-mirror';
import { tooltipRegistry } from './tooltip/tooltip-registry';
import { DocViewerOverlay } from './DocViewerOverlay';
import { pushWindow } from './window-stack';
import { registerStoreWindow, requestWindow, useWindowClose } from './register-window';
import { MODAL_ZINDEX } from './layout-constants';
import type { RVViewer } from '../rv-viewer';

// ─── Types ─────────────────────────────────────────────────────────────

/** Source descriptor for a PDF document. */
export type PdfSource =
  | { type: 'url'; url: string }
  /**
   * A document on another site (an AAS File element whose value is an http(s)
   * address, e.g. festo.com). Opened in a NEW BROWSER TAB: the overlay's reader
   * fetches the bytes, which a site without CORS headers refuses — and such
   * links often answer with a download, not a page. Exception: the open project
   * mirrors the address (`docs/aas/mirror.json`, rv-aas-document-mirror.ts) —
   * then the project copy opens inline, `#page=N` included.
   */
  | { type: 'external'; url: string }
  | {
    type: 'blob';
    aasId: string;
    zipPath: string;
    /** Legacy: an assets root whose `aasx/` holds the file. */
    basePath?: string;
    /**
     * Key of the AAS source that listed the id (plan-596) — the PDF is read
     * from exactly that source's archive. Falls back to the active source.
     */
    sourceKey?: string;
  };

/** A single PDF link attached to a node. */
export interface PdfLink {
  title: string;
  source: PdfSource;
}

// ─── Store ─────────────────────────────────────────────────────────────

interface PdfViewerState {
  open: boolean;
  url: string;
  title: string;
  initialPage?: number;
  loading: boolean;
  error: string;
  /** The shown document's address without its page ({@link pdfDocumentTarget}). */
  target?: string;
}

// ─── Document targets (plan-2578 P4, ui-surfaces W3/W11) ───────────────
//
// The viewer is a context window for ONE document: `ui.panel.open/close/toggle
// {panelId:'pdf-viewer', target}` address it by the document's address — the
// URL (http(s), blob: or a project-relative path) or `aasx:<aasId>/<zip path>`
// (`?source=<key>` names the AAS source) — with an optional `#page=N`. The
// page is metadata of the request, not of the identity: the same document on
// another page is the same window.

const AASX_PREFIX = 'aasx:';
const encodePath = (p: string): string => p.split('/').map(encodeURIComponent).join('/');

/** The `ui.panel.*` target of a document link (page from `initialPage` or the URL's `#page=N`). */
export function pdfDocumentTarget(source: PdfSource, initialPage?: number): string {
  const doc = source.type === 'blob'
    ? `${AASX_PREFIX}${encodeURIComponent(source.aasId)}/${encodePath(source.zipPath)}`
      + (source.sourceKey ? `?source=${encodeURIComponent(source.sourceKey)}` : '')
    : source.url.replace(/#.*$/, '');
  const page = initialPage ?? (source.type === 'blob' ? undefined : pageOfUrl(source.url));
  return page ? `${doc}#page=${page}` : doc;
}

/** The document part of a target — one document, one window. */
const documentOf = (target: string): string => target.replace(/#.*$/, '');

/**
 * A target back to a source; null when it is no document address. Untrusted
 * input (an agent's `target`): only http(s), `blob:` and scheme-less paths.
 */
export function parsePdfDocumentTarget(target: string): { source: PdfSource; initialPage?: number } | null {
  const doc = documentOf(target.trim());
  const initialPage = pageOfUrl(target);
  if (!doc) return null;
  if (doc.startsWith(AASX_PREFIX)) {
    const [path, query] = doc.slice(AASX_PREFIX.length).split('?');
    const slash = path.indexOf('/');
    if (slash <= 0 || slash === path.length - 1) return null;
    try {
      const aasId = decodeURIComponent(path.slice(0, slash));
      const zipPath = path.slice(slash + 1).split('/').map(decodeURIComponent).join('/');
      const sourceKey = query?.startsWith('source=') ? decodeURIComponent(query.slice('source='.length)) : undefined;
      return { source: { type: 'blob', aasId, zipPath, ...(sourceKey ? { sourceKey } : {}) }, initialPage };
    } catch { return null; }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(doc) && !/^(https?|blob):/i.test(doc)) return null;
  return { source: { type: 'url', url: doc }, initialPage };
}

/**
 * What a link knows beyond its address (title, the source it named, URL
 * ownership), keyed by document: the opener uses it when the toggle it
 * dispatched arrives. A few entries only; an owned object URL is used once.
 */
interface KnownPdfDocument { title: string; source: PdfSource; ownsUrl?: boolean }
const _knownDocuments = new Map<string, KnownPdfDocument>();
const KNOWN_DOCUMENTS_MAX = 32;
/** Forget a known document; an owned object URL the viewer never took is revoked here (Codex B2). */
function forgetPdfDocument(doc: string): void {
  const known = _knownDocuments.get(doc);
  _knownDocuments.delete(doc);
  if (known?.ownsUrl && known.source.type === 'url' && known.source.url !== _pdfState.url) URL.revokeObjectURL(known.source.url);
}
function rememberPdfDocument(doc: string, known: KnownPdfDocument): void {
  forgetPdfDocument(doc);
  _knownDocuments.set(doc, known);
  while (_knownDocuments.size > KNOWN_DOCUMENTS_MAX) forgetPdfDocument(_knownDocuments.keys().next().value!);
}

const titleOfSource = (source: PdfSource): string => {
  const path = source.type === 'blob' ? source.zipPath : source.url.replace(/[?#].*$/, '');
  return path.split('/').filter(Boolean).pop() || 'Document';
};

/** Track all blob URLs for cleanup. */
const _activeBlobUrls = new Set<string>();

let _pdfState: PdfViewerState = { open: false, url: '', title: '', loading: false, error: '' };
const _pdfListeners = new Set<() => void>();
let _pdfSnapshot = _pdfState;
/**
 * Identity of the latest open or close (Codex N4): an asynchronous load
 * (AASX extraction, mirrored read) lands only while it is still the latest —
 * a stale one never overwrites a newer document, and one finishing after a
 * close creates no object URL that nobody would revoke.
 */
let _pdfRequest = 0;

function notifyPdf(): void {
  _pdfSnapshot = { ..._pdfState };
  for (const l of _pdfListeners) l();
}

/** Open state for the `pdf-viewer` window opener (plan-2578 P4, core-window-openers). */
export const isPdfViewerOpen = (): boolean => _pdfState.open;
export function subscribePdfViewer(fn: () => void): () => void {
  _pdfListeners.add(fn);
  return () => { _pdfListeners.delete(fn); };
}

/**
 * Open the PDF viewer overlay.
 * source.type === 'url': direct URL (standalone PDFs)
 * source.type === 'blob': lazy extraction from AASX ZIP
 * source.type === 'external': the project's mirrored copy in the overlay when
 *   `docs/aas/mirror.json` lists the address, else a new browser tab (no overlay)
 */
export function openPdfViewer(
  title: string,
  source: PdfSource,
  options?: {
    initialPage?: number; /** `source.url` is an object URL the viewer now OWNS — revoked on close / switch. */ ownsUrl?: boolean;
    /** The document identity the window reports (`ui.panel.*` target); default the source's address. */
    document?: string;
  },
): void {
  const target = options?.document ?? documentOf(pdfDocumentTarget(source));
  if (source.type === 'external') {
    if (!/^https?:\/\//i.test(source.url)) return; // an AASX value is untrusted input
    const mirrored = lookupMirroredDocument(source.url);
    if (mirrored) {
      openMirrored(title, mirrored, options?.initialPage ?? pageOfUrl(source.url), target);
      return;
    }
    // Called from the click handler, so the browser treats it as a user gesture
    // and does not block the tab.
    window.open(source.url, '_blank', 'noopener,noreferrer');
    return;
  }
  // Revoke previous blob URL if switching PDFs
  if (_pdfState.url && _activeBlobUrls.has(_pdfState.url)) {
    URL.revokeObjectURL(_pdfState.url);
    _activeBlobUrls.delete(_pdfState.url);
  }

  const initialPage = options?.initialPage;
  const request = ++_pdfRequest;

  if (source.type === 'url') {
    if (options?.ownsUrl) _activeBlobUrls.add(source.url);
    _pdfState = { open: true, url: source.url, title, initialPage, loading: false, error: '', target };
    notifyPdf();
  } else {
    _pdfState = { open: true, url: '', title, initialPage, loading: true, error: '', target };
    notifyPdf();

    extractAasEntryBlob(source.aasId, source.zipPath, aasSourceOf(source))
      .then(({ blob }) => {
        if (request !== _pdfRequest) return;
        // The viewer owns this URL (revoked on close / switch), independent of
        // the package cache, so an evicted archive never pulls a PDF away.
        const blobUrl = URL.createObjectURL(blob);
        _activeBlobUrls.add(blobUrl);
        _pdfState = { ..._pdfState, url: blobUrl, loading: false, error: '' };
        notifyPdf();
      })
      .catch((err) => {
        if (request !== _pdfRequest) return;
        _pdfState = { ..._pdfState, loading: false, error: err instanceof Error ? err.message : String(err) };
        notifyPdf();
      });
  }
}

/** Open a project-mirrored external document in the overlay (async read, loading state meanwhile). */
function openMirrored(title: string, path: string, initialPage: number | undefined, target: string): void {
  if (_pdfState.url && _activeBlobUrls.has(_pdfState.url)) {
    URL.revokeObjectURL(_pdfState.url);
    _activeBlobUrls.delete(_pdfState.url);
  }
  const request = ++_pdfRequest;
  _pdfState = { open: true, url: '', title, initialPage, loading: true, error: '', target };
  notifyPdf();
  openMirroredDocument(path)
    .then(({ url, owned }) => {
      if (request !== _pdfRequest) { if (owned) URL.revokeObjectURL(url); return; }
      if (owned) _activeBlobUrls.add(url);
      _pdfState = { ..._pdfState, url, loading: false, error: '' };
      notifyPdf();
    })
    .catch((err) => {
      if (request !== _pdfRequest) return;
      _pdfState = { ..._pdfState, loading: false, error: err instanceof Error ? err.message : String(err) };
      notifyPdf();
    });
}

/** The AAS source a blob link names: its source key, a legacy base path, or the active source. */
function aasSourceOf(source: { basePath?: string; sourceKey?: string }): AasSource {
  if (source.sourceKey) {
    const byKey = getAasSourceByKey(source.sourceKey);
    if (byKey) return byKey;
  }
  if (source.basePath) return asAasSource(source.basePath);
  return getActiveAasSource();
}

/** Close the PDF viewer overlay and revoke the current blob URL. */
export function closePdfViewer(): void {
  _pdfRequest++;
  if (_pdfState.url && _activeBlobUrls.has(_pdfState.url)) {
    URL.revokeObjectURL(_pdfState.url);
    _activeBlobUrls.delete(_pdfState.url);
  }
  _pdfState = { open: false, url: '', title: '', loading: false, error: '' };
  notifyPdf();
}

/** Dispose: revoke ALL tracked blob URLs (called on plugin dispose / model unload). */
export function disposePdfViewer(): void {
  _pdfRequest++;
  for (const url of _activeBlobUrls) {
    URL.revokeObjectURL(url);
  }
  _activeBlobUrls.clear();
  _pdfState = { open: false, url: '', title: '', loading: false, error: '' };
  for (const doc of [..._knownDocuments.keys()]) forgetPdfDocument(doc);
  notifyPdf();
}

// ─── The window in the panel registry (plan-2578 P4, W3/W11) ───────────
//
// The viewer is a core surface of this module (its bridge registers below as
// well): the opener is registered with it, for the page's lifetime — straight
// on the leaf `panel-registry`, so no import cycle can reach it half-built.
// Every opening link is a view of `ui.panel.toggle` with the document as
// target; the same link a second time closes, another document retargets.

registerStoreWindow('pdf-viewer', {
  kind: 'context',
  title: 'Document viewer',
  targetRequired: 'Pass the document as target: its URL or aasx:<aasId>/<path in the package>, optionally with #page=N',
  shown: () => _pdfState.open && (_pdfState.target ?? true),
  // One document, one window: another page of it is the same target.
  targetKey: documentOf,
  subscribe: subscribePdfViewer,
  // A link's owned object URL that this toggle did not open is the implementation's to revoke.
  close: () => { const doc = _pdfState.target; closePdfViewer(); if (doc) forgetPdfDocument(doc); },
  open: (target) => {
    const doc = documentOf(target!);
    const known = _knownDocuments.get(doc);
    // ONE parser: a link's own document is known; only an agent's address is parsed.
    const parsed = known ? { source: known.source, initialPage: pageOfUrl(target!) } : parsePdfDocumentTarget(target!);
    if (!parsed) return `Not a document address: '${target}'`;
    // An owned object URL is handed over once; it is revoked when the viewer closes.
    if (known?.ownsUrl) _knownDocuments.delete(doc);
    openPdfViewer(known?.title ?? titleOfSource(parsed.source), parsed.source,
      { initialPage: parsed.initialPage, document: doc, ...(known?.ownsUrl ? { ownsUrl: true } : {}) });
  },
});

/**
 * A document link's click (W3): `ui.panel.toggle {panelId:'pdf-viewer', target}`
 * with the document's address and page; title and source travel with it.
 * An external document that the project does not mirror opens in a new
 * browser tab right away (a user gesture, no window of ours).
 * `viewer` is required in practice: the command refuses without it, so every
 * caller passes the viewer it renders in (guard: tests/pdf-open-passes-viewer).
 */
export function togglePdfDocument(
  title: string, source: PdfSource,
  options?: {
    initialPage?: number; ownsUrl?: boolean;
    /** Stable document identity when the source's URL is not one (a per-click object URL): the project path. */
    document?: string;
    /** `ui.panel.open` instead of the toggle: a step that must SHOW the document (a kiosk tour). */
    open?: boolean;
  },
  viewer?: RVViewer | null,
): void {
  if (source.type === 'external' && !lookupMirroredDocument(source.url)) {
    openPdfViewer(title, source, options);
    return;
  }
  const page = options?.initialPage;
  const target = options?.document ? `${documentOf(options.document)}${page ? `#page=${page}` : ''}` : pdfDocumentTarget(source, page);
  rememberPdfDocument(documentOf(target), { title, source, ...(options?.ownsUrl ? { ownsUrl: true } : {}) });
  void requestWindow(options?.open ? 'open' : 'toggle', 'pdf-viewer', target, viewer);
}

/** Current viewer state (read-only snapshot) — for tests and diagnostics. */
export function getPdfViewerState(): Readonly<PdfViewerState> {
  return _pdfSnapshot;
}

function usePdfViewerState(): PdfViewerState {
  return useSyncExternalStore(
    (cb) => { _pdfListeners.add(cb); return () => { _pdfListeners.delete(cb); }; },
    () => _pdfSnapshot,
  );
}

// ─── PDF Viewer Bridge (headless controller, rendered by App.tsx) ──────

function PdfViewerBridge() {
  const state = usePdfViewerState();
  // X, Escape and the error click are views of `ui.panel.close {panelId:'pdf-viewer'}`
  // (plan-2578 P4); the opener above closes the viewer.
  const requestClose = useWindowClose('pdf-viewer');
  // Defensive stack entry (plan-2578 W8, Codex P2-1): while the viewer is open
  // it is the top of the Escape order (modal band). Escape inside the modal is
  // MUI's and never reaches the stack; should the focus ever be outside it, the
  // stack closes the VIEWER — never a floating window painted beneath it.
  useEffect(() => {
    if (!state.open) return;
    return pushWindow({ id: 'pdf-viewer', kind: 'dialog', layer: MODAL_ZINDEX, context: 'body', close: requestClose });
  }, [state.open, requestClose]);
  if (!state.open) return null;

  let content: React.ReactNode;
  if (state.loading) {
    content = (
      <Box sx={{
        position: 'fixed', inset: 0, zIndex: 9000,
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        bgcolor: 'rgba(0,0,0,0.75)', pointerEvents: 'auto',
      }}>
        <CircularProgress />
      </Box>
    );
  } else if (state.error) {
    content = (
      <Box
        onClick={requestClose}
        sx={{
          position: 'fixed', inset: 0, zIndex: 9000,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          flexDirection: 'column', gap: 2,
          bgcolor: 'rgba(0,0,0,0.75)', pointerEvents: 'auto',
        }}
      >
        <Typography sx={{ color: '#f44336', fontSize: 14 }}>
          Failed to load PDF: {state.error}
        </Typography>
        <Typography variant="caption" sx={{ color: 'rgba(255,255,255,0.5)' }}>
          Click to close
        </Typography>
      </Box>
    );
  } else {
    content = <DocViewerOverlay url={state.url} title={state.title} initialPage={state.initialPage} onClose={requestClose} />;
  }

  // The PDF viewer is a CHILD MODAL (plan-2578 W1/W9, named exception): a
  // citation opens it from an open dialog (Ask AI, Search AI), so it must sit
  // above that dialog and hand focus back to it. A MUI Modal in the modal band
  // (theme.zIndex.modal, layout-constants MODAL_ZINDEX) mounted after its parent
  // paints above it; registering with MUI's shared ModalManager makes the parent
  // non-top, releasing its focus trap, and MUI restores focus to the parent on
  // close. Escape is MUI's (it takes focus on open); DocViewerOverlay consumes
  // the first Escape while its search box is open (preventDefault), so an
  // already consumed Escape never closes the viewer (MUI ignores defaultPrevented).
  // Focus stays contained (no `disableEnforceFocus`, Codex P2-1): closing the
  // search unmounts the focused field, DocViewerOverlay hands the focus to the
  // search toggle, and the trap keeps it in the viewer, so the next Escape is
  // MUI's again and closes the viewer, not a window beneath it.
  return (
    <Modal
      open
      onClose={(event: { defaultPrevented?: boolean }, reason) => {
        if (reason === 'escapeKeyDown' && event.defaultPrevented) return;
        requestClose();
      }}
      hideBackdrop
    >
      <div>{content}</div>
    </Modal>
  );
}

// Register the PdfViewerBridge as a controller (rendered by App.tsx getControllers() loop)
tooltipRegistry.registerController({ types: [], component: PdfViewerBridge });
