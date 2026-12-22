// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Checklist-only project setup. No manifest mutation and no work on project load. */
import type { ProjectStore } from '../project/project-store';
import { revisionOfBytes } from '../project/rv-scene-record';
import { clearProblem, reportProblem } from './problems-store';

export type AiMcpProject = Pick<ProjectStore, 'getProject' | 'getBackend' | 'getProjectDir' | 'isWritable'>;
export type ProjectMcpState = 'absent' | 'same' | 'other-url' | 'unreadable' | 'no-project' | 'read-only';
export type ProjectMcpWrite = 'written' | 'unchanged' | 'refused-unparsable' | 'refused-read-only' | 'failed';

const FILE = '.mcp.json';
const SERVER = 'realvirtual-CONNECT';

/** Read-time checklist feedback; an unreadable file grants no update action. */
export function projectMcpStateText(state: ProjectMcpState): string | null {
  switch (state) {
    case 'same': return "This project's .mcp.json already points to CONNECT";
    case 'other-url': return "This project's .mcp.json points to another CONNECT address";
    case 'unreadable': return "This project's .mcp.json could not be read, so CONNECT cannot update it.";
    default: return null;
  }
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parse(bytes: Uint8Array | null): Record<string, unknown> {
  const root: unknown = bytes === null ? {} : JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!object(root) || ('mcpServers' in root && !object(root.mcpServers))) throw new Error('Invalid MCP JSON');
  return root;
}

function same(root: Record<string, unknown>, url: string): boolean {
  const entry = object(root.mcpServers) ? root.mcpServers[SERVER] : undefined;
  return object(entry) && entry.type === 'http' && entry.url === url;
}

function writable(project: AiMcpProject | null | undefined): project is AiMcpProject {
  const backend = project?.getBackend();
  return !!project?.getProject() && project.isWritable() && !!project.getProjectDir()
    && backend?.kind === 'folder' && backend.writable && backend.isActive;
}

/** Unlike the tolerant document reader, distinguish a missing file from a denied or failed read. */
async function read(dir: FileSystemDirectoryHandle): Promise<Uint8Array | null> {
  let handle: FileSystemFileHandle;
  try {
    handle = await dir.getFileHandle(FILE);
  } catch (error) {
    if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'NotFoundError') return null;
    if (error instanceof Error && error.name === 'NotFoundError') return null;
    throw error;
  }
  return new Uint8Array(await (await handle.getFile()).arrayBuffer());
}

export async function readProjectMcpState(project: AiMcpProject | null | undefined, mcpUrl: string): Promise<ProjectMcpState> {
  if (!project?.getProject()) return 'no-project';
  if (!writable(project)) return 'read-only';
  try {
    const bytes = await read(project.getProjectDir()!);
    if (bytes === null) return 'absent';
    const root = parse(bytes);
    if (!object(root.mcpServers) || !(SERVER in root.mcpServers)) return 'absent';
    return same(root, mcpUrl) ? 'same' : 'other-url';
  } catch {
    return 'unreadable';
  }
}

export async function writeProjectMcpJson(project: AiMcpProject | null | undefined, mcpUrl: string): Promise<ProjectMcpWrite> {
  if (!writable(project)) return 'refused-read-only';
  const backend = project.getBackend()!;
  const dir = project.getProjectDir()!;
  const id = project.getProject()!.id;
  const problemId = `ai-project-mcp-json:${id}`;
  try {
    const bytes = await read(dir);
    let root: Record<string, unknown>;
    try {
      root = parse(bytes);
    } catch {
      reportProblem({
        id: problemId, severity: 'error', code: 'ai-project-mcp-json',
        title: "CONNECT could not update this project's .mcp.json",
        detail: '.mcp.json must contain valid UTF-8 and a JSON object, with mcpServers as an object when present. '
          + 'The file was left untouched. Correct it and try again.',
      });
      return 'refused-unparsable';
    }
    if (same(root, mcpUrl)) return 'unchanged';
    const servers = object(root.mcpServers) ? root.mcpServers : {};
    servers[SERVER] = { type: 'http', url: mcpUrl };
    root.mcpServers = servers;
    const expectedRevision = bytes === null ? 'create' : await revisionOfBytes(bytes);
    // Never lend a stale checklist the newly opened project's write permission.
    if (!writable(project) || project.getBackend() !== backend || project.getProjectDir() !== dir
      || project.getProject()?.id !== id) return 'refused-read-only';
    await backend.writeDocument(FILE, new TextEncoder().encode(JSON.stringify(root, null, 2) + '\n'), { expectedRevision });
    clearProblem(problemId);
    return 'written';
  } catch {
    return 'failed';
  }
}
