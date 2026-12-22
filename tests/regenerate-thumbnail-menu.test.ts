// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import type { ProjectTreeNode } from '../src/core/project/rv-project-tree';
import {
  treeNodeRegenerateItem, documentCardRegenerateItem, detailRegenerateAction, headerRegenerateItem,
  type RegenerateMenuState,
} from '../src/core/hmi/projects/regenerate-thumbnail-menu';

const project = { id: 'mine' };
const enabled: RegenerateMenuState = () => true;
const refused: RegenerateMenuState = () => ({ reason: 'Command refusal, verbatim.' });
function node(kind: ProjectTreeNode['kind'], extra: Partial<ProjectTreeNode> = {}): ProjectTreeNode {
  return { kind, rootId: 'mine', relPath: '', name: kind, path: `mine/${kind}`, types: [], hasOverrides: false, writable: true, children: [], ...extra };
}
const doc = (id: string) => node('document', { documentId: id });

describe('regenerate thumbnail menu targets (plan-2355 §9.4b)', () => {
  it('offers only the own project root and the open project header', () => {
    const expected = { key: 'regenerate-thumbnails', target: 'project', projectId: 'mine', label: 'Regenerate thumbnails' };
    expect(treeNodeRegenerateItem(node('root'), project, enabled)).toEqual(expected);
    expect(headerRegenerateItem(project, enabled)).toEqual(expected);
    expect(treeNodeRegenerateItem(node('root', { rootId: 'other' }), project, enabled)).toBeNull();
    expect(treeNodeRegenerateItem(node('root', { rootKind: 'catalog' }), project, enabled)).toBeNull();
    expect(headerRegenerateItem(null, enabled)).toBeNull();
  });

  it('collects folder documents recursively, prunes system/inert/foreign subtrees and deduplicates ids', () => {
    const folder = node('folder', { children: [
      doc('a'), node('folder', { children: [doc('b'), doc('a'), node('document'), node('file')] }),
      node('system', { children: [doc('system')] }),
      node('folder', { inert: true, children: [doc('inert-descendant')] }),
      node('folder', { rootId: 'foreign', children: [doc('foreign-descendant')] }),
      node('document', { inert: true, documentId: 'inert' }),
    ] });
    const state = vi.fn(enabled);
    expect(treeNodeRegenerateItem(folder, project, state)).toEqual({
      key: 'regenerate-thumbnails', target: 'documents', projectId: 'mine', ids: ['a', 'b'], label: 'Regenerate thumbnails',
    });
    expect(state).toHaveBeenCalledExactlyOnceWith({ target: 'documents', projectId: 'mine', ids: ['a', 'b'] });
  });

  it('offers no item for empty folders, system/inert nodes, files or unidentified documents', () => {
    const state = vi.fn(enabled);
    for (const n of [node('folder'), node('system'), node('file'), node('document'), node('root', { inert: true })]) {
      expect(treeNodeRegenerateItem(n, project, state)).toBeNull();
    }
    expect(state).not.toHaveBeenCalled();
  });

  it('uses single-document wording and ids for document nodes, cards and resolved detail paths', () => {
    const expected = { key: 'regenerate-thumbnails', target: 'documents', projectId: 'mine', ids: ['a'], label: 'Regenerate thumbnail' };
    expect(treeNodeRegenerateItem(doc('a'), project, enabled)).toEqual(expected);
    expect(documentCardRegenerateItem('a', project, enabled)).toEqual(expected);
    expect(detailRegenerateAction({ kind: 'document', documentId: 'a' }, project, enabled)).toEqual(expected);
    expect(detailRegenerateAction({ kind: 'documentPath', documentId: 'a' }, project, enabled)).toEqual(expected);
    expect(detailRegenerateAction({ kind: 'documentPath' }, project, enabled)).toBeNull();
    expect(detailRegenerateAction({ kind: 'none' }, project, enabled)).toBeNull();
    expect(documentCardRegenerateItem(null, project, enabled)).toBeNull();
    expect(documentCardRegenerateItem('a', project, enabled, { isRefFile: true })).toBeNull();
    expect(documentCardRegenerateItem('a', project, enabled, { isInert: true })).toBeNull();
  });

  it('uses every selected id and the unique selection count', () => {
    expect(detailRegenerateAction({ kind: 'documents', documentIds: ['a', 'b', 'c', 'a'] }, project, enabled)).toEqual({
      key: 'regenerate-thumbnails', target: 'documents', projectId: 'mine', ids: ['a', 'b', 'c'], label: 'Regenerate thumbnails (3)',
    });
    expect(detailRegenerateAction({ kind: 'documents', documentIds: [] }, project, enabled)).toBeNull();
  });

  it('keeps every offered surface disabled with the exact command refusal', () => {
    const items = [
      treeNodeRegenerateItem(node('root'), project, refused),
      treeNodeRegenerateItem(node('folder', { children: [doc('a')] }), project, refused),
      treeNodeRegenerateItem(doc('a'), project, refused),
      documentCardRegenerateItem('a', project, refused),
      detailRegenerateAction({ kind: 'document', documentId: 'a' }, project, refused),
      detailRegenerateAction({ kind: 'documentPath', documentId: 'a' }, project, refused),
      detailRegenerateAction({ kind: 'documents', documentIds: ['a', 'b'] }, project, refused),
      headerRegenerateItem(project, refused),
    ];
    for (const item of items) expect(item).toMatchObject({ disabled: true, reason: 'Command refusal, verbatim.' });
  });
});
