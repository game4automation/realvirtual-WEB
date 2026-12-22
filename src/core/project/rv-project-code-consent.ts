// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Native project imports run with the full authority of the page, outside the
 * script sandbox. Their origin + project decision is separate from permission
 * to run sandboxed model scripts. The service gates matching bundled code before import.
 */
import { useSyncExternalStore } from 'react';
import { viewerService } from '../hmi/usage-gate';
import { manifestDirectory, type CodeOpening } from '../engine/rv-script-trust';
import {
  answerCodeConsent, codeConsent, consentOrigin, pendingCodeConsent, registerCodeConsentHost,
  requestCodeConsent, resetCodeConsent, resetProjectConsentRecords, setCodeConsent, subscribeCodeConsent,
  _resetCodeConsentForTests, type CodeConsentRecord,
} from './rv-code-consent';

/** Local ids retain their legacy keys. A remote decision belongs to the
 * verified manifest directory captured by the loader, even on our own origin. */
export function projectCodeConsentKey(
  id: string, sourceOrigin: string | null, opening?: CodeOpening,
): string {
  // A local manifest id must never be interpreted as a complete HTTP key.
  if (sourceOrigin === null) return id.startsWith('project:') ? `project:local:${id}` : id;
  const origin = consentOrigin(sourceOrigin);
  if (origin) {
    const directory = opening && manifestDirectory(opening);
    if (!directory || directory.origin !== origin) return `project:unknown:${id}`;
    // Keep the directory's trailing "/:" separator unambiguous for arbitrary ids.
    return `project:${directory.href}:${encodeURIComponent(id)}`;
  }
  return `project:${sourceOrigin === 'unknown' ? 'unknown' : `unknown:${encodeURIComponent(sourceOrigin)}`}:${id}`;
}

export type ProjectCodeConsentRecord = CodeConsentRecord;
export interface PendingProjectCodeConsent {
  projectId: string;
  projectName: string;
  scriptRef: string;
  opening?: CodeOpening;
}

function key(id: string): string {
  return id.startsWith('project:') ? id
    : `project:${typeof location === 'undefined' ? 'local' : location.origin}:${id}`;
}
export function projectCodeConsent(id: string): 'granted' | 'denied' | null {
  if (!id) return null;
  // Only local ids can fall back to a legacy record.
  return codeConsent(key(id), id.startsWith('project:') ? undefined : id);
}
export function hasProjectCodeConsent(id: string): boolean { return projectCodeConsent(id) === 'granted'; }
export function setProjectCodeConsent(id: string, granted: boolean): void {
  if (id) setCodeConsent(key(id), granted);
}
export function resetProjectCodeConsent(id?: string): void {
  if (!id) { resetProjectConsentRecords(); return; }
  resetCodeConsent(key(id));
  if (!id.startsWith('project:')) resetCodeConsent(id);
}
export function pendingProjectCodeConsent(): (PendingProjectCodeConsent & { id: number }) | null {
  const pending = pendingCodeConsent();
  return pending?.kind === 'project' ? pending : null;
}
export const subscribeProjectCodeConsent = subscribeCodeConsent;
export function registerProjectCodeConsentHost(): () => void { return registerCodeConsentHost('project'); }
export function answerProjectCodeConsent(granted: boolean, requestId?: number): void {
  const pending = pendingCodeConsent();
  if (pending?.kind === 'project') answerCodeConsent(requestId ?? pending.id, granted);
}
export function requestProjectCodeConsent(request: PendingProjectCodeConsent): Promise<boolean> {
  if (request.opening?.closed) return Promise.resolve(false);
  if (viewerService.sessionId) return Promise.resolve(viewerService.trustProjectCode);
  if (!request.projectId) return Promise.resolve(false);
  const decided = projectCodeConsent(request.projectId);
  if (decided) return Promise.resolve(decided === 'granted');
  return requestCodeConsent({ ...request, kind: 'project', key: key(request.projectId) });
}
/**
 * The consent the model plugin manager asks before it runs a project's own compiled code (stage 2b,
 * R8): the identity of the open project (`ProjectStore.getCodeConsentIdentity`, which binds a CONNECT
 * folder's consent to its canonical path, plan-2394 E12) decides the record that is asked.
 */
export function runtimeScriptConsentFor(
  projectIdentity: { projectId: string; projectName: string; sourceOrigin: string | null } | undefined,
  scriptRef: string,
  verifiedOrigin = false,
  opening?: CodeOpening,
): boolean | Promise<boolean> {
  if (!projectIdentity?.projectId || opening?.closed) return false;
  const projectId = projectCodeConsentKey(projectIdentity.projectId, projectIdentity.sourceOrigin, opening);
  if (verifiedOrigin && consentOrigin(projectIdentity.sourceOrigin) && !viewerService.sessionId) {
    return projectCodeConsent(projectId) !== 'denied';
  }
  return requestProjectCodeConsent({
    projectId, opening,
    projectName: projectIdentity.projectName,
    scriptRef,
  });
}

export function usePendingProjectCodeConsent(): (PendingProjectCodeConsent & { id: number }) | null {
  return useSyncExternalStore(subscribeCodeConsent, pendingProjectCodeConsent, pendingProjectCodeConsent);
}
export const _resetProjectCodeConsentForTests = _resetCodeConsentForTests;
