// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { prepareOpen, type DocumentOpenContext } from '../engine/rv-document-open';
import { orderProjectRows } from './project-row-order';
import { resolveDocumentId } from './rv-doc-alias';
import { linkChoiceHref, ProjectLinkError, type LinkChoice } from './rv-project-link-error';
import { normalizeRefPath } from './rv-project-refs';
import { readLinkedProjects } from './rv-project-linked';
import { FolderBackend, type FolderBackendOptions } from './backends/folder-backend';
import { connectFolderOf } from '../engine/rv-local-filesystem';
import { documentsOf } from './rv-project-documents';
import type { ProjectStore } from './project-store';
import type { BundledBackend } from './backends/bundled-backend';
import type { ConnectProjectFolderRow } from './connect/connect-folder-types';
import { canonicalNameOf, type RvProject } from './rv-project-types';

/**
 * URL input only: exact id, normalized (case-sensitive) manifest path, unique display name.
 * With `projectId`, a miss offers the project's documents on the error card (plan-2677 F5), in
 * manifest order and by manifest id.
 */
export function resolveDeepLinkDocument<D extends { id: string; path: string; name: string }>(
  value: string, documents: readonly D[], projectId?: string, idOnly = false,
): D {
  for (const matches of [
    documents.filter(d => d.id === value),
    idOnly ? [] : documents.filter(d => normalizeRefPath(d.path) === normalizeRefPath(value)),
    idOnly ? [] : documents.filter(d => d.name === value),
  ]) {
    if (matches.length > 1) throw new ProjectLinkError('document-ambiguous',
      `Document "${value}" is ambiguous in the selected project. Use its manifest path or id.`);
    if (matches.length === 1) return matches[0]!;
  }
  const choices = projectId ? documents.map(d => ({ label: d.name || d.id, href: linkChoiceHref(projectId, d.id) })) : [];
  throw new ProjectLinkError('document-not-member', `Document "${value}" is not in the selected project.`,
    choices, choices.length ? 'Documents in this project:' : '');
}

/** The linked-list slug is input metadata; the handle key remains the manifest id. */
export function resolveLinkedProjectId(value: string): string {
  if (!value.trim()) throw new ProjectLinkError('project-not-found', 'The project link does not name a project.');
  const linked = readLinkedProjects();
  let matches = linked.filter(row => row.id === value);
  if (!matches.length) matches = linked.filter(row => row.slug.toLowerCase() === value.trim().toLowerCase());
  if (matches.length > 1) throw new ProjectLinkError('project-ambiguous', `Project "${value}" is ambiguous. Use its project id.`);
  return matches[0]?.id ?? value;
}

/** One URL open after project hydration; an explicit project never searches other sources. */
export async function openDocumentLink(value: string, opts: {
  search: string;
  /** A legacy scene address is an id or an alias, never a typed path or display name. */
  idOnly?: boolean;
  openContext?: DocumentOpenContext;
  store: Pick<ProjectStore, 'getProject' | 'getReadProvider' | 'getBundledRegistry' | 'openBundledProject'>;
  openDocument: (id: string, project: RvProject | null) => Promise<void>;
}): Promise<void> {
  const openContext = prepareOpen('document', value, opts.openContext);
  openContext.check();
  const explicitProject = new URLSearchParams(opts.search).has('project');
  const { store } = opts;
  // Resolve at every invocation, including the browser and bundled retries.
  // The original project may have no relation to the document that finally opens.
  const openDocument = (id: string) => { openContext.commit(); return opts.openDocument(id, store.getProject()); };
  let documentId = value;
  try {
    const project = store.getProject();
    documentId = resolveDeepLinkDocument(resolveDocumentId(value), documentsOf(project), project?.id, opts.idOnly).id;
  } catch (error) {
    // Old unqualified id/alias links retain their existing project lookup. Ambiguity never guesses.
    if (explicitProject || !(error instanceof ProjectLinkError) || error.reason !== 'document-not-member') throw error;
  }
  const moved = explicitProject ? null : await (await import('./rv-relocated-documents'))
    .relocatedBundledTarget(store.getReadProvider(), documentId, store.getBundledRegistry());
  openContext.check();
  if (moved && !await store.openBundledProject(moved.projectId, openContext)) {
    throw new Error('The relocated document project could not be opened.');
  }
  try {
    await openDocument(documentId);
  } catch (error) {
    openContext.check();
    if (explicitProject) throw error;
    if (!moved && await (await import('./browser-doc-lookup')).switchToBrowserDoc(documentId, openContext)) await openDocument(documentId);
    else if (moved || !await (await import('./rv-bundled-document-routing')).openBundledDocumentFallback({
      error, search: opts.search, documentId,
      currentProjectId: store.getProject()?.id ?? null,
      registry: store.getBundledRegistry(),
      openBundledProject: id => store.openBundledProject(id, openContext),
      openDocument,
    })) throw error;
  }
}

type WriterHost = FolderBackendOptions['writerHost'];
type ManifestWritten = (backend: FolderBackend, project: RvProject) => void;

/** A CONNECT folder handle as the active project, with the open invariants of ProjectStore.openProjectFolder. */
async function openConnectLink(value: string, handle: FileSystemDirectoryHandle, writerHost: WriterHost, onManifestWritten: ManifestWritten) {
  const backend = new FolderBackend(handle, { writable: true, writerHost });
  const project = await backend.readManifest();
  if (!project) throw new ProjectLinkError('project-not-found', `Project "${value}" has no readable project.json.`);
  // Same CONNECT open invariants as ProjectStore.openProjectFolder (plan-2394 M6): complete tree,
  // local manifest base, and own writers keep the active store consistent.
  const ops = connectFolderOf(handle)?.ops;
  const incomplete = await ops?.refusalToOpen(true);
  if (incomplete) throw new ProjectLinkError('project-not-found', incomplete);
  ops?.rememberManifest(project, true);
  ops?.onManifestWritten(p => onManifestWritten(backend, p));
  return { backend, project, dir: handle };
}

/** Remaining explicit sources, after browser handles and the registry; never another project. */
export async function resolveRemainingProjectLink(
  value: string, wanted: string | null, permissionMissing: boolean, writerHost: WriterHost,
  rootBackend: BundledBackend, rootManifest: RvProject | null,
  onManifestWritten: ManifestWritten = () => {},
) {
  if (rootManifest && (rootManifest.id === value
    || (rootManifest.canonicalName || canonicalNameOf(rootManifest.name)).toLowerCase() === value.trim().toLowerCase())) {
    return { backend: rootBackend, project: rootManifest, dir: null };
  }
  let connectRows: readonly ConnectProjectFolderRow[] = [];
  const handle = __RV_EMBED__ ? null
    : await (await import('./connect/connect-project-folders')).resolveConnectProjectFolder(value, { listed: rows => { connectRows = rows; } });
  if (handle) return openConnectLink(value, handle, writerHost, onManifestWritten);
  if (permissionMissing && readLinkedProjects().some(row => row.id === wanted)) {
    throw new ProjectLinkError('folder-permission', `Folder permission is missing for project "${value}". Open the project overview to grant access.`);
  }
  // plan-2677 F5: the projects this page can read, instead of an empty viewer.
  const choices = projectChoices([
    ...connectRows.filter(r => r.state === 'ready').map(r => ({ id: r.projectId, name: r.name })),
    ...readLinkedProjects().map(r => ({ id: r.id, name: r.name })),
    ...(rootManifest ? [{ id: rootManifest.id, name: rootManifest.name }] : []),
  ]);
  throw new ProjectLinkError('project-not-found', `Project "${value}" was not found.`, choices, choices.length ? 'Projects you can open:' : '');
}

/**
 * `?source=connect` (plan-2677 F8, D5): only the CONNECT folder with this project id or selector, before
 * bundled projects and browser handles. Not there or not ready is the error card with the linked
 * folders to choose from, never a quiet fall back to another source (node-identity 4 by analogy).
 */
export async function resolveConnectOnlyLink(value: string, writerHost: WriterHost, onManifestWritten: ManifestWritten = () => {}) {
  if (!value.trim()) throw new ProjectLinkError('project-not-found', 'The project link does not name a project.');
  if (__RV_EMBED__) throw new ProjectLinkError('project-not-found', `Project "${value}" is not linked in CONNECT: this build has no CONNECT project folders.`);
  const handle = await (await import('./connect/connect-project-folders')).resolveConnectProjectFolder(value, { required: true });
  if (!handle) throw new ProjectLinkError('project-not-found', `Project "${value}" is not linked in CONNECT.`);
  return openConnectLink(value, handle, writerHost, onManifestWritten);
}

/** One choice per project id, first label wins, Browser project first, then the given order. */
export function projectChoices(rows: readonly { id: string; name: string }[]): LinkChoice[] {
  const seen = new Set<string>();
  const out: LinkChoice[] = [];
  for (const row of orderProjectRows(rows)) {
    if (!row.id || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push({ label: row.name || row.id, href: linkChoiceHref(row.id) });
  }
  return out;
}
