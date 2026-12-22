// SPDX-License-Identifier: AGPL-3.0-only
import { prepareOpen, type DocumentOpenContext } from '../engine/rv-document-open';
import { isValidProjectV2 } from './rv-project-types';
import { getLocalStorage } from '../rv-safe-storage';

/** Strict, read-only lookup: never invokes the browser backend's recovery path. Blocked storage
 *  (private mode, denied site data) reads as "not there" — resolved inside the try, never as a
 *  default parameter, which would throw past it and fail every `?doc=` deep link. */
export function browserHasDocument(id: string, storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    const raw = (storage ?? getLocalStorage())?.getItem('rv-project/browser/workspace-default');
    if (!raw) return false;
    const project: unknown = JSON.parse(raw);
    return isValidProjectV2(project) && project.id === 'workspace-default'
      && project.documents?.filter(row => row.id === id).length === 1;
  } catch { return false; }
}

/** Active rows take precedence without even reading browser storage. */
export function docRouteTarget(activeIds: readonly string[], id: string, storage?: Pick<Storage, 'getItem'>): 'active' | 'browser' | 'missing' {
  return activeIds.includes(id) ? 'active' : browserHasDocument(id, storage) ? 'browser' : 'missing';
}

/** Boot `?doc=` fallback (plan-2321): only the browser project lists the id -> switch to it; true = switched, caller opens it. */
export async function switchToBrowserDoc(id: string, inherited?: DocumentOpenContext): Promise<boolean> {
  const openContext = prepareOpen('document', id, inherited);
  const { getProjectStore } = await import('./project-store');
  const { documentsOf } = await import('./rv-project-documents');
  openContext.check();
  const store = getProjectStore();
  const target = docRouteTarget(documentsOf(store.getProject()).map(row => row.id), id);
  return target === 'browser' && await store.openWorkspaceProject({ openContext });
}
