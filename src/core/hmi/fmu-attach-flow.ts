// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** FMU picker, project copy and attachment, loaded only when requested by the UI. */
import type { ActiveAssetContext } from '../editor/active-asset-store';
import type { DocumentGuardResult } from '../editor/rv-editor-guard-core';
import type { ProjectBackend } from '../project/backends/project-backend';
import type { FmuPackage } from '../ops/rv-fmu-ops';
import { getProjectStore } from '../project/project-store';
import { isGuardError } from '../editor/rv-editor-guard-core';
import { commandRegistry, type CapturedContext } from './rv-command-registry';
import { ensureFmuAttachCommandRegistered } from './fmu-attach-command-descriptors';
import { reportProblem, clearProblem } from './problems-store';

export interface FmuAttachTarget {
  active: ActiveAssetContext;
  handle: DocumentGuardResult;
  backend: ProjectBackend | null;
  captured: CapturedContext;
  current: () => boolean;
}

const ATTACH_REFUSED_CODE = 'fmu-attach-refused';

/** Let the user choose one `.fmu`. Resolves null on cancel. */
export function pickFmuFile(): Promise<File | null> {
  return pickLocalFile('.fmu');
}

/**
 * Let the user choose one local file matching `accept` (an `<input accept>`
 * value, e.g. `.aasx`). Resolves null on cancel. Shared by the FMU attach and
 * the AASLink "Import AASX…" action (plan-596).
 */
export function pickLocalFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.style.display = 'none';
    let settled = false;
    const finish = (file: File | null): void => {
      if (settled) return;
      settled = true;
      input.remove();
      resolve(file);
    };
    input.addEventListener('change', () => finish(input.files?.[0] ?? null));
    input.addEventListener('cancel', () => finish(null));
    document.body.appendChild(input);
    input.click();
  });
}

/** Parse a local Blob for callers that need package metadata. Attachment reads the project copy. */
export async function readFmuPackage(file: Blob, fileName: string): Promise<FmuPackage> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { readModelDescription, sha256OfPackage } = await import('../engine/rv-fmu-model-description');
  const [description, sha256] = await Promise.all([readModelDescription(bytes), sha256OfPackage(bytes)]);
  return { fileName, sha256, bytes, description };
}

function refusalId(nodePath: string): string {
  return `${ATTACH_REFUSED_CODE}:${nodePath}`;
}

/**
 * Attach a `.fmu` to the node at `nodePath` of the OPEN editor document.
 * `file` omitted → file picker. Returns true when the op ran.
 */
export async function runAttachFmu(nodePath: string, file: File | null | undefined, target: FmuAttachTarget): Promise<boolean> {
  const { active, handle, backend, captured, current } = target;
  let copied: string | null = null;
  let chosen: File | null = null;
  const check = () => {
    if (!current()) throw new Error(`The active document or project changed. ${copied ? `The copied FMU remains at ${copied}; it was not attached.` : 'No FMU was copied or attached.'}`);
  };
  try {
    if (isGuardError(handle)) throw new Error(handle.error);
    check();
    if (!backend || backend.kind === 'bundled' || !backend.writable) throw new Error('The open project is read-only: FMU files cannot be imported.');
    ensureFmuAttachCommandRegistered();
    // Central rules also gate the UI before the picker and project copy.
    await commandRegistry.preload(['fmu.attach']);
    check();
    const allowed = commandRegistry.enabled('fmu.attach', { path: nodePath, relPath: 'fmu/package.fmu' }, active.viewer);
    if (allowed !== true) throw new Error(allowed.reason);
    chosen = file === undefined ? await pickFmuFile() : file;
    check();
    if (!chosen) return false;
    const bytes = new Uint8Array(await chosen.arrayBuffer());
    check();
    const files = backend.listAllFiles ? await backend.listAllFiles() : [];
    check();
    const base = chosen.name.replace(/\.fmu$/i, '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '') || 'package';
    const existing = new Set(files.map(p => p.toLowerCase()));
    let relPath = `fmu/${base}.fmu`;
    for (let n = 2; existing.has(relPath.toLowerCase()); n++) relPath = `fmu/${base}_${n}.fmu`;
    // Also cover backends without a complete listing, with CAS as the final race guard.
    while (await backend.readDocument(relPath)) {
      check();
      existing.add(relPath.toLowerCase());
      let n = 2;
      do { relPath = `fmu/${base}_${n++}.fmu`; } while (existing.has(relPath.toLowerCase()));
    }
    check();
    const beforeCopy = commandRegistry.enabled('fmu.attach', { path: nodePath, relPath }, active.viewer);
    if (beforeCopy !== true) throw new Error(beforeCopy.reason);
    if (!backend.writable) throw new Error('The open project is read-only: FMU files cannot be imported.');
    await backend.writeDocument(relPath, bytes, { expectedRevision: 'create' });
    copied = relPath;
    check();
    const result = await commandRegistry.execute('fmu.attach', { path: nodePath, relPath }, {
      origin: 'ui', viewer: active.viewer, context: captured, isCurrent: current,
    });
    check();
    if (!result.ok) throw new Error(result.reason);
    clearProblem(refusalId(nodePath));
    return true;
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    console.warn(`[fmu] attach refused for ${nodePath}:`, e);
    reportProblem({
      id: refusalId(nodePath),
      severity: 'warning',
      code: ATTACH_REFUSED_CODE,
      title: `FMU could not be attached: ${chosen?.name ?? 'package'}`,
      detail: message,
      nodePath,
    });
    return false;
  }
}

