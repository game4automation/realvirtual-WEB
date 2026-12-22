// SPDX-License-Identifier: AGPL-3.0-only
import type { RVViewer } from '../rv-viewer';
import type { PlannerEntryIntent } from './planner-entry-intent';
import { commandRegistry } from '../hmi/rv-command-registry';
import { getProjectStore } from '../project/project-store';
import { documentLinkProjectId } from '../project/rv-document-link-project';
import { documentsOf } from '../project/rv-project-documents';
import { fetchHostedLibraryIndex, HOSTED_LIBRARY_BASE_URL } from '../library/hosted-library-index';
import { showInstruction } from '../hmi/instruction-store';

import { isOnlineLibraryAppWideActive } from '../library/library-online-app-wide';
import { REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF } from '../project/rv-project-types';

const arrivals = new WeakMap<RVViewer, AbortController>();
/** What the arrival needs from the planner plugin to frame the part it placed. */
interface PlacedRootLookup { getPlacedRootById?(id: string): object | null | undefined }

/**
 * The `layout.place` arguments of a part link: at the origin, and WITHOUT `y`
 * (plan-2592 K4), so the part's default height applies — a mounted part
 * (`WebPivot.MountHeight`, e.g. a Delta robot) hangs at its mounting height, every
 * other part stands on the floor as before.
 */
export function entryPlaceArgs(part: string, libraryProjectId: string): { catalogId: string; x: number; z: number; libraryProjectId: string } {
  return { catalogId: part, x: 0, z: 0, libraryProjectId };
}

/** Consent is granted by the caller. A started create may finish bytes then row
 * in its captured browser backend. Supersession prevents its open, URL, attach,
 * reveal and toast; it never deletes the created bytes. One arrival per viewer.
 * A valid part link also PLACES that part at the origin of the new, empty
 * document through `layout.place` (the same command as web_layout_place) and
 * frames it. Public catalogue feature, not development-gated (Thomas, 2026-11-27).
 */
export async function applyPlannerEntryArrival(viewer: RVViewer, intent: PlannerEntryIntent): Promise<void> {
  if (arrivals.has(viewer)) return;
  const raw = new URLSearchParams(location.search);
  const controller = new AbortController();
  arrivals.set(viewer, controller);
  const store = getProjectStore();
  let backend = store.getBackend();
  let openId = viewer.documentOpenId;
  const current = () => !controller.signal.aborted && store.getBackend() === backend && viewer.documentOpenId === openId;
  const toast = (text: string) => { if (current()) showInstruction({ id: 'entry-planner', text, style: 'toast', source: 'entry-planner', anchor: { kind: 'edge', edge: 'bottom' } }); };
  const fail = (reason: string) => toast(`Could not create a new planner document: ${reason}`);
  if (!await store.guardPlannerArrival()) { fail('cancelled'); return; }
  if (!current()) return;
  const index = intent.library ? await fetchHostedLibraryIndex() : null;
  if (!current()) return;
  if (store.getProject()?.id !== 'workspace-default') {
    if (!await store.openWorkspaceProject({ skipDirtyGuard: true })) { fail('browser project could not be opened'); return; }
    if (controller.signal.aborted || store.getProject()?.id !== 'workspace-default') return;
    backend = store.getBackend();
    openId = viewer.documentOpenId;
  }
  if (!current() || backend?.kind !== 'browser') return;
  const date = new Date();
  const base = `Planner – ${date.getFullYear()}-${String(date.getMonth()+1).padStart(2,'0')}-${String(date.getDate()).padStart(2,'0')}`;
  const names = new Set(documentsOf(store.getProject()).map(row => row.name));
  let name = base;
  for (let n = 2; names.has(name); n++) name = `${base} (${n})`;
  // Commands register lazily (mcp bridge / dashboard); an entry boot may have neither yet.
  (await import('../hmi/document-commands')).ensureDocumentCommandsRegistered();
  (await import('../library/library-commands')).ensureLibraryCommandsRegistered();
  (await import('../hmi/camera-commands')).ensureCameraCommandsRegistered();
  if (!current()) return;
  const unsubscribe = store.subscribe(() => {
    if (store.getBackend() !== backend) controller.abort();
  });
  try {
    const result = await commandRegistry.execute('document.create', { name, mintId: true }, { viewer, origin: 'ui', signal: controller.signal, isCurrent: current });
    if (controller.signal.aborted || store.getBackend() !== backend) return;
    if (!result.ok) { fail(result.reason); return; }
    const value = result.value as { documentId?: string; openId?: number; opened?: boolean; error?: string };
    if (!value?.documentId) { fail(value?.error ?? 'document creation refused'); return; }
    if (value.opened === false) return;
    // create opens the document itself; a different open means navigation won.
    if (viewer.documentOpenId !== openId && viewer.documentOpenId !== value.openId) return;
    openId = viewer.documentOpenId;
    if (!current()) return;
    const url = new URL(location.href);
    // plan-2589: the new document's project qualifies it (none on a served deploy or the demo build).
    const linkProject = documentLinkProjectId(store);
    // Appended, so the entry's `?doc=…&mode=planner` shape stays as it was.
    url.search = new URLSearchParams({
      doc: value.documentId, mode: 'planner', ...(linkProject ? { project: linkProject } : {}),
    }).toString();
    history.replaceState(history.state, '', url);
    const library = index?.libraries.find(row => row.slug === intent.library);
    if (intent.invalid.includes('library') || (intent.library && !library)) {
      toast(`Library "${intent.library ?? raw.get('library') ?? ''}" is not available here — opened an empty planner.`); return;
    }
    if (!library) {
      if (intent.part || intent.invalid.includes('part')) toast('A part link needs a library — opened an empty planner.');
      return;
    }
    const dispatch = (id: string, args: unknown) => commandRegistry.execute(id, args, { viewer, origin: 'ui', signal: controller.signal, isCurrent: current });
    if (!current()) return;
    if (!(library.projectId === REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF && isOnlineLibraryAppWideActive()) && !store.getProject()?.libraries?.some(row => typeof row !== 'string' && row.projectId === library.projectId)) {
      const attached = await dispatch('library.attach', { projectId: library.projectId, hint: `${HOSTED_LIBRARY_BASE_URL}${library.slug}/project.json` });
      if (!current()) return;
      if (!attached.ok) { toast(`Library "${library.name}" could not be loaded — try again later.`); return; }
    }
    if (!current()) return;
    const revealed = await dispatch('library.reveal', { projectId: library.projectId, ...(intent.part ? { documentId: intent.part } : {}) });
    if (!current()) return;
    if (intent.invalid.includes('part') || (!revealed.ok && revealed.reason.includes('was not found'))) {
      if (!current()) return;
      await dispatch('library.reveal', { projectId: library.projectId });
      if (!current()) return;
      toast(`Part "${intent.part ?? raw.get('part') ?? ''}" was not found in ${library.name} — showing the whole library.`);
    } else if (!revealed.ok) toast(`Library "${library.name}" could not be loaded — try again later.`);
    else if (intent.part) {
      // The part link opens the part itself: one placement at the origin of the empty document.
      const placed = await dispatch('layout.place', entryPlaceArgs(intent.part, library.projectId));
      if (!current()) return;
      if (!placed.ok) { toast(`Part "${intent.part}" could not be placed: ${placed.reason}`); return; }
      const id = (placed.value as { id?: string } | undefined)?.id;
      const root = id ? (viewer.getPlugin?.('layout-planner') as PlacedRootLookup | undefined)?.getPlacedRootById?.(id) : null;
      const path = root ? viewer.registry?.getPathForNode(root as never) : null;
      // Framing is a convenience: a camera that cannot frame leaves the placement as it is.
      await dispatch('camera.fit', path ? { paths: [path] } : {});
    }
  } catch (error) { fail(error instanceof Error ? error.message : String(error)); }
  finally { unsubscribe(); }
}
