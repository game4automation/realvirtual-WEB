// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2302 acceptance 2026-11-09: "badges and infos of the online library only
 * in the tooltip". Cards, lists and the detail card show name and picture; the
 * origin, licence, library, tags and the SimReady notice are in the tooltip.
 * The one badge left on screen is the "Online · Beta" area marking.
 */

import PANEL_SOURCE from '../src/plugins/layout-planner/LayoutLibraryPanel.tsx?raw';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { LibrarySourceHeader } from '../src/core/library/LibrarySourceBadge';
import { LIBRARY_SOURCE_BADGES, SIMREADY_IMPORT_NOTICE } from '../src/core/library/library-source-badge';
import { ProjectTree } from '../src/core/hmi/projects/ProjectTree';
import { buildProjectTree } from '../src/core/project/rv-project-tree';
import { LibraryPartSourceInfo } from '../src/core/library/LibraryPartSourceInfo';
import { LibraryPartTooltip } from '../src/core/library/LibraryPartTooltip';
import { AssetCard } from '../src/core/library/AssetCard';
import { ProjectsDetailPane } from '../src/core/hmi/projects/ProjectsDetailPane';
import type { LibraryCatalogEntry } from '../src/core/library/library-types';

afterEach(cleanup);

const GANTRY = {
  id: 'pallethandling-loadinggantry', name: 'Loading Gantry', category: 'custom', glbUrl: '',
  tags: ['gantry', 'portal', 'palletizing'],
  license: { id: 'realvirtual-library-1.0', name: 'realvirtual Library License 1.0' },
} as LibraryCatalogEntry;

describe('library part info lives in the tooltip', () => {
  it('Test_PartTooltip_Hierarchy_NameOriginLicenseLibraryTags', () => {
    render(<LibraryPartTooltip name={GANTRY.name} source={{ id: 'parts', location: 'hosted' }}
      libraryLabel="realvirtual Online Library" license={GANTRY.license} tags={GANTRY.tags} />);
    const tip = screen.getByTestId('library-part-tooltip');
    expect(screen.getByTestId('library-part-tooltip-name').textContent).toBe('Loading Gantry');
    expect(screen.getByTestId('library-origin-chip').textContent).toBe(LIBRARY_SOURCE_BADGES.hosted.word);
    expect(within(tip).getByText('realvirtual Library License 1.0')).toBeTruthy();
    expect(within(tip).getByText('realvirtual Online Library')).toBeTruthy();
    expect(tip.textContent).toContain('Use only within realvirtual. For demonstration purposes only - no warranty that technical parameters (dimensions, masses, limits, kinematics) are correct. No redistribution, no use in other tools, no AI training.');
    expect(within(tip).getByText('gantry, portal, palletizing')).toBeTruthy();
    // No link inside a non-interactive tooltip.
    expect(within(tip).queryByRole('link')).toBeNull();
    const text = tip.textContent ?? '';
    expect(text.indexOf('Loading Gantry')).toBeLessThan(text.indexOf('Online'));
    expect(text.indexOf('Online')).toBeLessThan(text.indexOf('License'));
  });

  it('Test_PartTooltip_SimReadySource_ShowsNotice', () => {
    render(<LibraryPartTooltip name="Crate" source={{ providerId: 'simready' }} />);
    expect(screen.getByTestId('library-part-tooltip-simready').textContent).toBe(SIMREADY_IMPORT_NOTICE);
    expect(screen.getByTestId('library-origin-chip').textContent).toBe('Source');
  });

  it('Test_PartTooltip_CcLicense_ShortName', () => {
    render(<LibraryPartTooltip name="Pallet" license={{ id: 'CC-BY-4.0', name: 'Creative Commons Attribution 4.0' }} />);
    expect(screen.getByText('CC BY 4.0')).toBeTruthy();
    expect(screen.getByTestId('library-part-tooltip').textContent).toMatch(/For demonstration purposes only - no warranty that technical parameters/);
    expect(screen.queryByTestId('library-origin-chip')).toBeNull();
  });

  it('Test_LibraryCard_InfosInTooltip_NotOnCard', async () => {
    const { container } = render(<AssetCard entry={GANTRY} showTags={false} richTooltip tooltipOpen
      tooltip={<LibraryPartTooltip name={GANTRY.name} source={{ id: 'parts', location: 'hosted' }} license={GANTRY.license} tags={GANTRY.tags} />} />);
    const tip = await screen.findByTestId('library-part-tooltip');
    expect(within(tip).getByText('gantry, portal, palletizing')).toBeTruthy();
    expect(within(tip).getByText('realvirtual Library License 1.0')).toBeTruthy();
    // The card itself (the tooltip renders in a portal outside it) carries the name only.
    expect(container.textContent).toContain('Loading Gantry');
    expect(container.textContent).not.toMatch(/portal|palletizing|License|Use only|Online/);
  });

  it('Test_PlannerCard_HidesTags_UsesPartTooltip', () => {
    const src = PANEL_SOURCE;
    expect(src).toContain('showTags={false}');
    expect(src).toContain('<LibraryPartTooltip');
    expect(src).not.toContain('<LibraryLicense');
  });

  it('Test_DetailCard_InfoIcon_TooltipHoldsSourceAndLicense', async () => {
    render(<ProjectsDetailPane title={GANTRY.name} extra={
      <LibraryPartSourceInfo source={{ id: 'parts', location: 'hosted' }} entry={GANTRY} libraryLabel="realvirtual Online Library" />
    } />);
    expect(screen.queryByTestId('library-source-badge')).toBeNull();
    expect(screen.queryByText('realvirtual Library License 1.0')).toBeNull();
    fireEvent.mouseOver(screen.getByTestId('library-part-info'));
    const tip = await screen.findByTestId('library-part-tooltip');
    expect(within(tip).getByText('realvirtual Library License 1.0')).toBeTruthy();
    expect(within(tip).getByTestId('library-origin-chip').textContent).toContain('Online');
  });
});

describe('area marking and the Libraries tree', () => {
  it('Test_AreaHeader_OnlyOnlineBeta', () => {
    const { unmount } = render(<LibrarySourceHeader source={{ kind: 'hosted' }} />);
    expect(screen.getByTestId('library-source-badge').textContent).toBe('Online · Beta');
    expect(screen.getByTestId('library-source-badge').title).toBe(LIBRARY_SOURCE_BADGES.hosted.tooltip);
    unmount();
    for (const kind of ['bundled', 'source', 'local', 'browser']) {
      const r = render(<LibrarySourceHeader source={{ kind }} />);
      expect(r.container.textContent).toBe('');
      expect(screen.queryByText(SIMREADY_IMPORT_NOTICE)).toBeNull();
      r.unmount();
    }
  });

  it.each([
    ['bundled', 'Built-in', 'Inventory2Icon'],
    ['hosted', 'Online · Beta', 'CloudIcon'],
    ['source', 'Source', 'CloudDownloadIcon'],
  ])('Test_ProjectTree_%s_IconOnly_WordInTooltip', async (kind, word, icon) => {
    const roots = buildProjectTree([{
      id: 'library', name: 'Parts', kind: 'catalog', writable: false, sourceKind: kind,
      files: [],
    }]);
    render(<ProjectTree roots={roots} height={300} />);
    const holder = screen.getByTestId('library-source-icon');
    expect(within(holder).getByTestId(icon)).toBeTruthy();
    expect(holder.textContent).toBe('');
    fireEvent.mouseOver(holder);
    const tip = await screen.findByTestId('library-source-tooltip');
    expect(within(tip).getByTestId('library-origin-chip').textContent).toBe(word);
  });
});
