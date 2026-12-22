// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-doc-project-lookup — which project owns the document a `?doc=<id>` link names, when the
 * link names no project (plan-2589, LOP #663).
 *
 * Document ids are unique per project, not globally (the same id lives in two projects), so an
 * unqualified link cannot be opened in "whatever project the boot restores". This module reads the
 * manifest of every project the browser can read WITHOUT a prompt and answers:
 *
 *  - exactly one project lists the id → that project (the boot adds `?project=` and opens it
 *    through the explicit project path);
 *  - several projects list it → ambiguous, named, nothing is opened (no silent choice);
 *  - none lists it → not found, naming every project the scan could not read (no folder access,
 *    an unreadable or invalid `project.json`, CONNECT too slow), because the document may be there.
 *
 * One project id counts once, and only through the source the explicit opener
 * (`ProjectStore.resolveActiveProject`) would pick for it: bundled demo → linked folder → other
 * bundled projects → deploy-root manifest → CONNECT folder → browser project. A copy can never
 * vouch for the source of the same id that the opener actually opens.
 *
 * Loaded only through a dynamic `import()` from the boot, and only for such a link
 * (tier-boundary 7). It reads; it never writes a manifest, a handle or a display record
 * (documents-projects 2). Hits come from a valid `project.json` only, and a manifest that cannot
 * be read is named, never skipped (documents-projects 1). The URL value is input, never a stored
 * reference (node-identity 4: ambiguity is named, not guessed); the project is written by id, its
 * name is only a label (node-identity 13).
 */

import { ProjectLinkError } from './rv-project-link-error';
import { isValidProjectV2 } from './rv-project-types';
import { readLocalStorage } from '../rv-safe-storage';

/** One project the scan could read. */
export interface DocProjectSource {
  /** The manifest's project id, which is what `?project=` takes. */
  projectId: string;
  /** Display label for the message only. */
  name: string;
  /** Ids of the manifest's `documents[]` rows. */
  documentIds: readonly string[];
}

/** A project the scan could not read; the document may be in it. */
export interface DocProjectBlocked {
  projectId: string;
  name: string;
  /** `access`: no folder grant without a prompt; `unreadable`: missing/invalid manifest or no answer in time. */
  reason: 'access' | 'unreadable';
}

/** What one source contributes: what it could read, and what it could not. */
export interface DocProjectSourceResult {
  sources: DocProjectSource[];
  blocked: DocProjectBlocked[];
}

export type DocProjectLookup =
  | { kind: 'unique'; projectId: string; name: string; unchecked: DocProjectBlocked[] }
  | { kind: 'ambiguous'; projects: { projectId: string; name: string }[] }
  | { kind: 'none'; blocked: DocProjectBlocked[] };

/**
 * Pure decision. `sources` are in the opener's precedence order: the first source of a project id
 * decides for that project, later ones with the same id are ignored. A blocked project that another
 * source could read is not reported.
 */
export function decideDocProject(
  documentId: string,
  sources: readonly DocProjectSource[],
  blocked: readonly DocProjectBlocked[] = [],
): DocProjectLookup {
  const owners = new Map<string, DocProjectSource>();
  for (const source of sources) {
    if (source.projectId && !owners.has(source.projectId)) owners.set(source.projectId, source);
  }
  const hits = [...owners.values()].filter(source => source.documentIds.includes(documentId));
  const seen = new Set<string>();
  const unread = blocked.filter(b => {
    const key = b.projectId || `?${b.name}`;
    if ((b.projectId && owners.has(b.projectId)) || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (hits.length === 1) {
    return { kind: 'unique', projectId: hits[0]!.projectId, name: hits[0]!.name || hits[0]!.projectId, unchecked: unread };
  }
  if (hits.length > 1) {
    return { kind: 'ambiguous', projects: hits.map(h => ({ projectId: h.projectId, name: h.name || h.projectId })) };
  }
  return { kind: 'none', blocked: unread };
}

/** The error card text for an ambiguous link. */
export function ambiguousDocumentError(
  documentId: string,
  projects: readonly { projectId: string; name: string }[],
): ProjectLinkError {
  const list = projects.map(p => `${p.name} (?project=${p.projectId})`).join(', ');
  return new ProjectLinkError('document-ambiguous',
    `Document "${documentId}" is in several projects: ${list}. Choose the project in the project overview, `
    + 'or add ?project=<id> to the link.');
}

function labelOf(list: readonly DocProjectBlocked[]): string {
  return list.map(b => b.name || b.projectId).join(', ');
}

/** The error card text when no readable project lists the id. */
export function documentNotFoundError(documentId: string, blocked: readonly DocProjectBlocked[]): ProjectLinkError {
  const access = blocked.filter(b => b.reason === 'access');
  const unreadable = blocked.filter(b => b.reason === 'unreadable');
  const parts: string[] = [];
  if (access.length) {
    parts.push(` Folder access has lapsed for ${labelOf(access)}: open the project overview, grant access `
      + 'and open the link again.');
  }
  if (unreadable.length) parts.push(` The project.json of ${labelOf(unreadable)} could not be read.`);
  if (!parts.length) parts.push(' Open the project overview to choose a project.');
  return new ProjectLinkError('document-not-member',
    `Document "${documentId}" was not found in any linked project.${parts.join('')}`);
}

// ─── Sources (browser) ──────────────────────────────────────────────────

/** Where the scan reads from. Injected in tests; production reads the real stores. */
export interface DocProjectScanDeps {
  /** The bundled demo: the opener takes it before a linked folder of the same id. */
  demo: () => Promise<DocProjectSourceResult>;
  linked: () => Promise<DocProjectSourceResult>;
  /** Further bundled projects of the deploy. */
  bundled: () => Promise<DocProjectSourceResult>;
  root: () => Promise<DocProjectSourceResult>;
  connect: () => Promise<DocProjectSourceResult>;
  browser: () => DocProjectSourceResult;
}

function sourceOf(project: unknown, fallbackName = ''): DocProjectSource | null {
  if (!isValidProjectV2(project) || !project.id) return null;
  return {
    projectId: project.id,
    name: project.name || fallbackName || project.id,
    documentIds: (project.documents ?? []).map(row => row.id),
  };
}

const EMPTY: DocProjectSourceResult = { sources: [], blocked: [] };

/** `project.json` of a directory handle, read as bytes only: no migration, no cache, no write. */
async function readProjectJson(dir: FileSystemDirectoryHandle): Promise<unknown> {
  const file = await (await dir.getFileHandle('project.json')).getFile();
  return JSON.parse(await file.text());
}

async function linkedSources(): Promise<DocProjectSourceResult> {
  const [{ listLinkedProjects }, fs] = await Promise.all([
    import('./rv-project-linked'),
    import('../engine/rv-local-filesystem'),
  ]);
  const result: DocProjectSourceResult = { sources: [], blocked: [] };
  await Promise.all((await listLinkedProjects()).map(async row => {
    let handle: FileSystemDirectoryHandle | null = null;
    try {
      // Never a prompt at boot; the same mode the explicit opener asks for afterwards.
      handle = await fs.getFolderHandle(fs.projectHandleKey(row.id), { mode: 'readwrite', prompt: false });
    } catch { handle = null; }
    if (!handle) { result.blocked.push({ projectId: row.id, name: row.name, reason: 'access' }); return; }
    const source = await readProjectJson(handle).then(p => sourceOf(p, row.name), () => null);
    if (source) result.sources.push(source);
    else result.blocked.push({ projectId: row.id, name: row.name, reason: 'unreadable' });
  }));
  return result;
}

async function bundledSourcesOf(which: 'demo' | 'others'): Promise<DocProjectSourceResult> {
  const { getProjectStore } = await import('./project-store');
  const registry = getProjectStore().getBundledRegistry();
  if (which === 'others') await registry.ready;
  const members = which === 'demo' ? [registry.demo()] : registry.others();
  const result: DocProjectSourceResult = { sources: [], blocked: [] };
  await Promise.all(members.map(async member => {
    const source = sourceOf(await member.backend.readManifest().catch(() => null), member.name);
    // A deploy without the demo folder is not a project to name (documents-projects 1: no project).
    if (source) result.sources.push(source);
    else if (which === 'others') result.blocked.push({ projectId: member.projectId, name: member.name, reason: 'unreadable' });
  }));
  return result;
}

async function rootSources(): Promise<DocProjectSourceResult> {
  const { getProjectStore } = await import('./project-store');
  const root = getProjectStore().getRootBackend();
  const manifest = await root.readManifest().catch(() => null);
  if (!root.hasDeployedManifest()) return EMPTY;
  const source = sourceOf(manifest);
  return source ? { sources: [source], blocked: [] }
    : { sources: [], blocked: [{ projectId: '', name: 'the deploy root', reason: 'unreadable' }] };
}

async function connectSources(): Promise<DocProjectSourceResult> {
  if (__RV_EMBED__) return EMPTY;
  const [folders, { CONNECT_DEADLINES }] = await Promise.all([
    import('./connect/connect-project-folders'),
    import('./connect/connect-folder-client'),
  ]);
  // ONE deadline over the list and every manifest read: the boot never waits longer for CONNECT
  // than an explicit `?project=` link does for its discovery. What finished in time counts; what
  // did not is named, never dropped.
  const controller = new AbortController();
  const done: DocProjectSource[] = [];
  const pending = new Map<string, DocProjectBlocked>();
  const failed: DocProjectBlocked[] = [];
  let listed = false;
  const work = (async () => {
    const list = await folders.loadConnectProjectFolders(controller.signal);
    listed = true;
    if (list.status !== 'available') return;
    await Promise.all(list.rows.filter(row => row.state === 'ready').map(async row => {
      const label = { projectId: row.projectId, name: row.name || row.folderName, reason: 'unreadable' as const };
      pending.set(row.id, label);
      try {
        const source = sourceOf(await readProjectJson(folders.openConnectFolderHandle(row)), row.name);
        if (source) done.push(source); else failed.push(label);
      } catch { failed.push(label); }
      pending.delete(row.id);
    }));
  })().catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([work, new Promise<void>(resolve => { timer = setTimeout(resolve, CONNECT_DEADLINES.listMs); })]);
  clearTimeout(timer);
  controller.abort();
  const late = [...pending.values()];
  // A CONNECT that did not even list in time is reported like an explicit link's timeout would be.
  if (!listed) late.push({ projectId: '', name: 'CONNECT project folders', reason: 'unreadable' });
  return { sources: [...done], blocked: [...failed, ...late] };
}

function browserSources(): DocProjectSourceResult {
  const raw = readLocalStorage('rv-project/browser/workspace-default');
  if (!raw) return EMPTY;
  try {
    const row = sourceOf(JSON.parse(raw));
    return row && row.projectId === 'workspace-default' ? { sources: [row], blocked: [] } : EMPTY;
  } catch { return EMPTY; }
}

const DEFAULT_DEPS: DocProjectScanDeps = {
  demo: () => bundledSourcesOf('demo'),
  linked: linkedSources,
  bundled: () => bundledSourcesOf('others'),
  root: rootSources,
  connect: connectSources,
  browser: browserSources,
};

/** Scan every readable project for the document id. Never throws, never prompts. */
export async function lookupDocProject(
  documentId: string,
  deps: DocProjectScanDeps = DEFAULT_DEPS,
): Promise<DocProjectLookup> {
  const failedSource = (name: string): DocProjectSourceResult =>
    ({ sources: [], blocked: [{ projectId: '', name, reason: 'unreadable' }] });
  const results = await Promise.all([
    deps.demo().catch(() => EMPTY),
    deps.linked().catch(() => failedSource('linked project folders')),
    deps.bundled().catch(() => failedSource('bundled projects')),
    deps.root().catch(() => failedSource('the deploy root')),
    deps.connect().catch(() => failedSource('CONNECT project folders')),
  ]);
  let browser = EMPTY;
  try { browser = deps.browser(); } catch { browser = EMPTY; }
  results.push(browser);
  return decideDocProject(documentId, results.flatMap(r => r.sources), results.flatMap(r => r.blocked));
}

/**
 * Should the boot scan at all? Only for a `?doc=<id>` or legacy `?scene=<id>` that the boot's
 * document route will actually open and that names no project: never for `doc=new`, a special
 * scene route, `glb`, an explicit or hosted project, the CONNECT embed (model-empty boot) or the
 * public demo build (its links stay as opened, terms-gate contract).
 */
export function shouldLookupDocProject(params: URLSearchParams, env: {
  hostedProject: boolean; connectEmbed: boolean; publicDemo: boolean; firebaseDemo: boolean;
}): string | null {
  if (params.has('project') || params.has('projectUrl') || params.has('glb')) return null;
  if (env.hostedProject || env.connectEmbed || env.publicDemo || env.firebaseDemo) return null;
  const scene = params.get('scene');
  if (scene) return scene === 'empty' || scene.startsWith('builtin:') || scene.startsWith('published:') ? null : scene;
  const doc = (params.get('doc') ?? '').trim();
  return doc && doc !== 'new' ? doc : null;
}
