// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { ProjectKindChips, useProjectKindFilter } from '../src/core/hmi/projects/ProjectKindChips';
import { ProjectsList, type ProjectListRow } from '../src/core/hmi/projects/ProjectsList';
import { TransferTargetDialog } from '../src/core/hmi/projects/TransferTargetDialog';
import {
  KIND_FILTER_STORAGE_KEY, PROJECT_KIND_LABELS, PROJECT_KIND_OPTIONS, type KindSelection,
} from '../src/core/hmi/projects/project-kind-filter';
import { ACCENT, ACCENT_TINT, INK_HIGH, INK_MID, PROJECT_KIND_BORDER, PROJECT_KIND_BORDER_SELECTED } from '../src/core/hmi/shared-sx';
import { rvDarkTheme } from '../src/core/hmi/theme';
import HOST from '../src/core/hmi/projects/ProjectsDashboardHost.tsx?raw';

const rows: ProjectListRow[] = [
  { id: 'lib', name: 'Parts', kind: 'library', hint: 'local', canManage: true },
  { id: 'demo', name: 'Demo Cell', kind: 'demo', hint: 'bundled' },
];
const setKind = vi.fn();
function Harness({ searching = false, list = rows, term }: { searching?: boolean; list?: ProjectListRow[]; term?: string }) {
  const filter = useProjectKindFilter(list);
  return <>
    <ProjectKindChips rows={list} selection={filter.selection} onChange={filter.select} />
    {searching ? <div data-testid="search-groups">{list.map(row => <span key={row.id}>{row.name}</span>)}</div>
      : <ProjectsList rows={filter.rows} search={term} activeProjectId={null} modeLocked={false}
          onOpenProject={() => {}} onAdd={() => {}} onNew={() => {}} onLocate={() => {}} onRemove={() => {}}
          onRenameProject={() => {}} onDeleteProject={() => {}} onSetProjectKind={setKind}
          onClearKindFilter={filter.selection.length ? filter.clear : undefined} />}
  </>;
}
beforeEach(() => { localStorage.removeItem(KIND_FILTER_STORAGE_KEY); setKind.mockClear(); });
afterEach(cleanup);

const kindCases = [
  ...PROJECT_KIND_OPTIONS.map(kind => ({ kind, key: kind, label: PROJECT_KIND_LABELS[kind] })),
  { kind: null, key: 'none', label: 'No kind' } as const,
];
const everyKindRows: ProjectListRow[] = kindCases.map(({ kind, key, label }) => ({
  id: key, name: `${label} project`, kind: kind ?? undefined, hint: 'local',
}));

/** Let the DOM serialize tokens in the same colour format as computed MUI styles. */
function cssColor(token: string): string {
  const swatch = document.createElement('span');
  swatch.style.color = token;
  document.body.appendChild(swatch);
  const color = getComputedStyle(swatch).color;
  swatch.remove();
  return color;
}

describe('project kind border colours', () => {
  it.each(kindCases)('$label uses only its border hue and strengthens it when selected', ({ kind, key, label }) => {
    const chips = (selection: KindSelection) => <ThemeProvider theme={rvDarkTheme}>
      <ProjectKindChips rows={everyKindRows} selection={selection} onChange={() => {}} />
    </ThemeProvider>;
    const view = render(chips([]));
    const chip = screen.getByRole('button', { name: `${label} 1` });
    const inactive = getComputedStyle(chip);
    const dimensions = [inactive.borderTopWidth, inactive.fontWeight];
    const background = inactive.backgroundColor;
    expect(inactive.borderTopColor).toBe(cssColor(PROJECT_KIND_BORDER[key]));
    expect(inactive.color).toBe(cssColor(INK_MID));
    expect(background).toBe(cssColor('transparent'));
    expect(chip.getAttribute('aria-pressed')).toBe('false');
    for (const property of ['borderTopColor', 'color', 'backgroundColor'] as const) {
      expect(inactive[property]).not.toBe(cssColor(ACCENT));
    }

    view.rerender(chips([kind]));
    const selected = getComputedStyle(chip);
    expect(selected.borderTopColor).toBe(cssColor(PROJECT_KIND_BORDER_SELECTED[key]));
    expect(selected.borderTopColor).not.toBe(cssColor(PROJECT_KIND_BORDER[key]));
    expect(selected.color).toBe(cssColor(INK_HIGH));
    expect(selected.backgroundColor).toBe(background);
    expect([selected.borderTopWidth, selected.fontWeight]).toEqual(dimensions);
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    for (const property of ['borderTopColor', 'color', 'backgroundColor'] as const) {
      expect(selected[property]).not.toBe(cssColor(ACCENT));
    }
    expect(selected.backgroundColor).not.toBe(cssColor(ACCENT_TINT));
  });

  it('keeps the accent selection look exclusively on All', () => {
    render(<Harness list={everyKindRows} />);
    const all = screen.getByRole('button', { name: 'All 5' });
    const active = getComputedStyle(all);
    expect(active.borderTopColor).toBe(cssColor(ACCENT));
    expect(active.color).toBe(cssColor(ACCENT));
    expect(active.backgroundColor).toBe(cssColor(ACCENT_TINT));
    fireEvent.click(screen.getByRole('button', { name: 'No kind 1' }));
    expect(all.getAttribute('aria-pressed')).toBe('false');
    expect(getComputedStyle(all).borderTopColor).not.toBe(cssColor(ACCENT));
    expect(getComputedStyle(all).color).toBe(cssColor(INK_MID));
  });

  it('matches every row badge to its inactive kind chip border, including on the open project', () => {
    render(<ThemeProvider theme={rvDarkTheme}>
      <ProjectKindChips rows={everyKindRows} selection={[]} onChange={() => {}} />
      <ProjectsList rows={everyKindRows} activeProjectId="library" modeLocked={false}
        onOpenProject={() => {}} onAdd={() => {}} onNew={() => {}} onLocate={() => {}} onRemove={() => {}}
        onRenameProject={() => {}} onDeleteProject={() => {}} />
    </ThemeProvider>);
    for (const kind of PROJECT_KIND_OPTIONS) {
      const badge = screen.getByTestId(`project-kind-${kind}`);
      const style = getComputedStyle(badge);
      const chip = screen.getByRole('button', { name: `${PROJECT_KIND_LABELS[kind]} 1` });
      expect(badge.textContent).toBe(PROJECT_KIND_LABELS[kind]);
      expect(style.borderTopColor).toBe(cssColor(PROJECT_KIND_BORDER[kind]));
      expect(style.borderTopColor).toBe(getComputedStyle(chip).borderTopColor);
      expect(style.color).toBe(cssColor(rvDarkTheme.palette.text.secondary));
      expect(style.backgroundColor).toBe(cssColor('transparent'));
      expect(style.color).not.toBe(cssColor(ACCENT));
    }
    // No kind has a neutral filter chip; rows without a recognised kind keep their existing absence of a badge.
    expect(screen.getByTestId('project-row-none')).toBeTruthy();
    expect(screen.queryByTestId('project-kind-none')).toBeNull();
  });
});

describe('project kind chips and row menu', () => {
  it('searches project names and keeps the browser first only for matching terms', () => {
    const list: ProjectListRow[] = [...rows, { id: 'a', name: 'Alpha project' },
      { id: 'workspace-default', name: 'Browser project', hint: 'browser' }];
    const view = render(<Harness list={list} term="PROJECT" />);
    const ids = () => screen.queryAllByTestId(/^project-row-/).map(el => el.dataset.testid);
    expect(ids()).toEqual(['project-row-workspace-default', 'project-row-a']);
    view.rerender(<Harness list={list} term="alpha" />);
    expect(ids()).toEqual(['project-row-a']);
    view.rerender(<Harness list={list} term="missing" />);
    expect(ids()).toEqual([]);
  });

  it('pins Browser project above bundled and linked rows only while it matches', () => {
    render(<Harness list={[...rows, { id: 'workspace-default', name: 'Browser project', hint: 'browser' }]} />);
    expect(screen.getAllByTestId(/^project-row-/).map(el => el.dataset.testid))
      .toEqual(['project-row-workspace-default', 'project-row-demo', 'project-row-lib']);
    fireEvent.click(screen.getByRole('button', { name: 'Library 1' }));
    expect(screen.queryByTestId('project-row-workspace-default')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All 3' }));
    expect(screen.getAllByTestId(/^project-row-/)[0].dataset.testid).toBe('project-row-workspace-default');
  });

  it('puts Browser project first in transfer targets only when offered', () => {
    const request = { mode: 'copy' as const, documentName: 'Blue', documentPath: 'Blue.glb' };
    const folder = { id: 'folder', label: 'Alpha' };
    const browser = { id: 'workspace-default', label: 'Browser project' };
    const dialog = (targets: typeof folder[]) => <TransferTargetDialog request={request}
      targets={targets} onConfirm={() => {}} onClose={() => {}} />;
    const view = render(dialog([folder, browser]));
    expect(screen.getAllByTestId(/^transfer-target-/)[0].dataset.testid).toBe('transfer-target-workspace-default');
    view.rerender(dialog([folder]));
    expect(screen.queryByTestId('transfer-target-workspace-default')).toBeNull();
  });

  it('displays publication projects without a badge, chip or kind menu', () => {
    render(<Harness list={[...rows, { id: 'x', name: 'Publication', kind: 'examples', hint: 'local', canManage: true }]} />);
    expect(screen.queryByTestId('project-kind-x')).toBeNull();
    expect(screen.queryByRole('button', { name: /Examples/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Project actions for Publication' }));
    expect(screen.queryByRole('menuitem', { name: 'Kind ▸' })).toBeNull();
  });

  it('persists selection through remount; badges follow the filtered rows', () => {
    const view = render(<Harness />);
    expect(screen.getByTestId('project-kind-lib').textContent).toBe('Library');
    fireEvent.click(screen.getByRole('button', { name: 'Library 1' }));
    expect(screen.queryByTestId('project-row-demo')).toBeNull();
    view.unmount(); render(<Harness />);
    expect(screen.getByRole('button', { name: 'Library 1' }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByTestId('project-row-demo')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'All 2' }));
    expect(screen.getByTestId('project-row-demo')).toBeTruthy();
  });

  it('keeps search groups complete while chips change and applies selection after search clears', () => {
    const view = render(<Harness searching />);
    fireEvent.click(screen.getByRole('button', { name: 'Library 1' }));
    expect(screen.getByTestId('search-groups').textContent).toContain('Parts');
    expect(screen.getByTestId('search-groups').textContent).toContain('Demo Cell');
    view.rerender(<Harness />);
    expect(screen.getByTestId('project-row-lib')).toBeTruthy();
    expect(screen.queryByTestId('project-row-demo')).toBeNull();
    // The host cannot be mounted cheaply: pin that its search still receives the complete input.
    expect(HOST).toContain('projectRows.map(r => ({');
    expect(HOST).toContain('rows={kindFilter.rows}');
  });

  it('offers Show all for a remembered selection with no results, even when chips are hidden', () => {
    localStorage.setItem(KIND_FILTER_STORAGE_KEY, '["internal"]');
    render(<Harness list={[rows[0]!]} />);
    expect(screen.queryByRole('group', { name: 'Filter projects by kind' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'No projects of this kind — show all' }));
    expect(screen.getByTestId('project-row-lib')).toBeTruthy();
  });

  it('sets kind through the linked-row submenu', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Project actions for Parts' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Kind ▸' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Internal' }));
    expect(setKind).toHaveBeenCalledWith('lib', 'internal');
  });

  it.each(['bundled', 'browser', 'connect'] as const)('offers no Kind menu for %s rows', hint => {
    render(<Harness list={[{ id: 'x', name: 'Other', kind: 'future', hint, canManage: false }]} />);
    expect(screen.queryByTestId('project-kind-x')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Project actions for Other' })).toBeNull();
  });
});
