// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { collectGallery, type GallerySource } from '../src/core/hmi/welcome-gallery/welcome-gallery-collect';
import { SHOWCASE_CATEGORIES, SHOWCASE_GALLERY_AREAS } from '../src/core/project/rv-showcase';

it('omits empty areas and sorts featured, order, then name without mutating rows', () => {
  const documents = [
    { name: 'Z', showcase: { Category: 'robotics', Order: 0 } },
    { name: 'B', showcase: { Category: 'robotics', Featured: true, Order: 5 } },
    { name: 'A', showcase: { Category: 'robotics', Featured: true, Order: 5 } },
    { name: 'First', showcase: { Category: 'robotics', Featured: true, Order: 1 } },
    { name: 'Hidden', showcase: { Category: 'unknown' } }, { name: 'No metadata' },
  ];
  const groups = collectGallery([{ project: { documents } } as GallerySource]);
  expect(groups).toHaveLength(1);
  expect(groups[0].cards.map(card => card.document.name)).toEqual(['First', 'A', 'B', 'Z']);
  expect(documents[0].name).toBe('Z');
  expect(collectGallery([])).toEqual([]);
});

it('orders the areas for the welcome page (17.12.2026)', () => {
  const documents = SHOWCASE_CATEGORIES.map(({ id }) => ({ name: id, showcase: { Category: id } })).reverse();
  const groups = collectGallery([{ project: { documents } } as GallerySource]);
  expect(groups.map(group => group.id)).toEqual([
    '3d-hmi-maintenance', 'virtual-commissioning', 'layout-planning-des', 'robotics',
    'packaging-material-flow', 'process-industry', 'cad-import-engineering', 'simulation-physics']);
  const combined = groups.find(group => group.id === 'layout-planning-des');
  expect(combined?.cards.map(card => card.document.name)).toEqual(['discrete-event-simulation', 'layout-planning']);
});

it('assigns every showcase category to exactly one gallery area', () => {
  const assigned = SHOWCASE_GALLERY_AREAS.flatMap(area => [...area.categories]);
  expect(assigned.sort()).toEqual(SHOWCASE_CATEGORIES.map(category => category.id).sort());
});
