// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Loaded by the import dialog / MCP, never by startup.
import { connectFolderOf } from '../../engine/rv-local-filesystem';
import type { ProjectBackend } from '../backends/project-backend';
import { getProjectStore } from '../project-store';

/** Capture the open CONNECT project, so a later project switch cannot change the picker. */
export function connectImportProject(backend = getProjectStore().getBackend(), hostname = typeof location === 'undefined' ? '' : location.hostname) {
  const directory = (backend as (ProjectBackend & { directory?: FileSystemDirectoryHandle }) | null)?.directory;
  if (!backend || !directory || !connectFolderOf(directory)) return null;
  if (!['localhost', '127.0.0.1', '[::1]'].includes(hostname)) return null;
  return { backend, directory, folderId: connectFolderOf(directory)!.folderId };
}

/** Metadata-only getFile: CONNECT keeps the source bytes on disk until a consumer asks for them. */
export async function connectImportFile(directory: FileSystemDirectoryHandle, relPath: string): Promise<File> {
  const parts = relPath.trim().replace(/\\/g, '/').split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || /[:\0]/.test(p))) throw new Error('Invalid project-relative file path');
  const name = parts.pop()!;
  for (const part of parts) directory = await directory.getDirectoryHandle(part);
  return (await directory.getFileHandle(name)).getFile();
}
