// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DraftsSection } from '../src/core/drafts/DraftsSection';
import { projectRowsWithBrowser } from '../src/core/drafts/drafts-verbs';
import HOST from '../src/core/hmi/projects/ProjectsDashboardHost.tsx?raw';
const h = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../src/core/project/rv-workspace-default', () => ({
  WORKSPACE_DEFAULT_PROJECT_ID: 'workspace-default',
  openWorkspaceDefaultBackend: () => ({ readManifest: h.read }),
}));
afterEach(() => { cleanup(); vi.clearAllMocks(); });
it('keeps the browser row first, unique and not removable with either project open', () => {
  const browser = { id: 'workspace-default', name: 'Browser project', canManage: true, canUnlink: true };
  for (const rows of [[{ ...browser, id: 'folder' }], [browser, browser]]) {
    const result = projectRowsWithBrowser(rows, browser);
    expect(result[0]).toEqual({ ...browser, canManage: false, canUnlink: false });
    expect(result.filter(row => row.id === browser.id)).toHaveLength(1);
  }
});
it('reads browser drafts independently of the active folder and exposes Open', async () => {
  h.read.mockResolvedValue({ id: 'workspace-default', documents: [
    { id: 'draft', path: 'Drafts/Untitled.glb', name: 'Untitled' },
    { id: 'other', path: 'Other.glb', name: 'Other' },
  ] });
  const open = vi.fn();
  render(<DraftsSection busy={false} onOpen={open} />);
  expect(await screen.findByText('Untitled')).toBeDefined();
  expect(screen.queryByText('Other')).toBeNull();
  expect(screen.getByText('Drafts · Browser project')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: /Untitled/ }));
  expect(open).toHaveBeenCalledWith('draft');
  open.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(open).toHaveBeenCalledWith('draft');
  // Host follows the existing one-list source guard pattern; it is too large to render here.
  expect(HOST).toContain("projectRowsWithBrowser(");
  expect(HOST).toMatch(/openProjectDocument\(\{ projectId: 'workspace-default'/);
  expect(HOST).toContain("backend: 'browser', documentId: id");
});

it('hides an empty drafts section and keeps busy rows inert', async () => {
  h.read.mockResolvedValue({ id: 'workspace-default', documents: [] });
  const open = vi.fn();
  const view = render(<DraftsSection busy={false} onOpen={open} />);
  await vi.waitFor(() => expect(h.read).toHaveBeenCalled());
  expect(screen.queryByTestId('drafts-section')).toBeNull();
  view.unmount();
  h.read.mockResolvedValue({ id: 'workspace-default', documents: [
    { id: 'draft', path: 'Drafts/Untitled.glb', name: 'Untitled' },
  ] });
  render(<DraftsSection busy onOpen={open} />);
  await screen.findByText('Untitled');
  fireEvent.click(screen.getByRole('button', { name: /Untitled/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Open' }));
  expect(open).not.toHaveBeenCalled();
});
it('places drafts inside the shared list below chips, outside search results', () => {
  expect(HOST).toContain('beforeSections={!kioskSingleProject');
  expect(HOST.indexOf('<ProjectKindChips')).toBeLessThan(HOST.indexOf('<ProjectsList'));
  expect(HOST).toMatch(/<ProjectsList\s+search=\{dash.search\}[\s\S]*dash.search.trim\(\) !== ''[\s\S]*<ModelSearchResults/);
  expect(HOST).toContain('<AddActionButton label="New document" align="start"');
  expect(HOST).toMatch(/<AddActionButton label="New document"[\s\S]*?import\('\.\.\/document-commands'\)\)\.startNewDraft\(viewer\)/);
});
