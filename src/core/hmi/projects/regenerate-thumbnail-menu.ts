// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { walkProjectTree, type ProjectTreeNode } from '../../project/rv-project-tree';

/** Targets are resolved by the view; availability belongs entirely to the command. */
export type RegenerateMenuTarget =
  | { target: 'project'; projectId: string }
  | { target: 'documents'; projectId: string; ids: readonly string[] };

export type RegenerateMenuItem = RegenerateMenuTarget & {
  key: string;
  label: string;
  disabled?: boolean;
  reason?: string;
};

export type RegenerateMenuState = (target: RegenerateMenuTarget) => true | { reason: string };
type Project = { id: string } | null;

function item(target: RegenerateMenuTarget, label: string, state: RegenerateMenuState): RegenerateMenuItem {
  const enabled = state(target);
  return {
    ...target, key: 'regenerate-thumbnails', label,
    ...(enabled === true ? {} : { disabled: true, reason: enabled.reason }),
  };
}

export function headerRegenerateItem(project: Project, state: RegenerateMenuState): RegenerateMenuItem | null {
  return project ? item({ target: 'project', projectId: project.id }, 'Regenerate thumbnails', state) : null;
}

export function treeNodeRegenerateItem(
  node: ProjectTreeNode, project: Project, state: RegenerateMenuState,
): RegenerateMenuItem | null {
  if (!project || node.rootId !== project.id || node.rootKind === 'catalog' || node.inert || node.kind === 'system') return null;
  if (node.kind === 'root') return headerRegenerateItem(project, state);
  if (node.kind === 'document') return documentCardRegenerateItem(node.documentId, project, state);
  if (node.kind !== 'folder') return null;
  const ids = new Set<string>();
  const blocked = new Set<ProjectTreeNode>();
  for (const child of walkProjectTree([node])) {
    if (blocked.has(child) || child.kind === 'system' || child.inert || child.rootId !== project.id) {
      for (const descendant of child.children) blocked.add(descendant);
      continue;
    }
    if (child.kind === 'document' && child.documentId) ids.add(child.documentId);
  }
  return ids.size ? item({ target: 'documents', projectId: project.id, ids: [...ids] }, 'Regenerate thumbnails', state) : null;
}

export function documentCardRegenerateItem(
  documentId: string | null | undefined, project: Project, state: RegenerateMenuState,
  options: { isRefFile?: boolean; isInert?: boolean } = {},
): RegenerateMenuItem | null {
  return project && documentId && !options.isRefFile && !options.isInert
    ? item({ target: 'documents', projectId: project.id, ids: [documentId] }, 'Regenerate thumbnail', state)
    : null;
}

/** documentPath supplies its resolved manifest id, or no id when there is no row. */
export function detailRegenerateAction(
  selection: { kind: 'document' | 'documentPath'; documentId?: string }
    | { kind: 'documents'; documentIds: readonly string[] }
    | { kind: 'none' },
  project: Project, state: RegenerateMenuState,
): RegenerateMenuItem | null {
  if (selection.kind === 'none') return null;
  if (selection.kind !== 'documents') return documentCardRegenerateItem(selection.documentId, project, state);
  const ids = [...new Set(selection.documentIds)];
  return project && ids.length
    ? item({ target: 'documents', projectId: project.id, ids }, `Regenerate thumbnails (${ids.length})`, state)
    : null;
}
