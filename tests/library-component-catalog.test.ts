// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineDataFeatures } from '../src/features/data-features.register';
import { McpSceneTools } from '../src/plugins/mcp-bridge/rv-mcp-scene-tools';
import type { RVViewer } from '../src/core/rv-viewer';
import { normalizeCatalogEntry } from '../src/core/library/library-store';

describe('catalog descriptions with lazy library bodies (plan-2667 F7)', () => {
  it.each(['app', 'private', 'hosted'])('%s reads catalog type and register text before activation, then ensures full docs', async origin => {
    const entry = normalizeCatalogEntry({ id: `renamed-${origin}`, name: 'Unrelated part name',
      glbUrl: 'unrelated.glb', category: 'conveyor', componentType: 'ChainTransferUnit' }, `https://${origin}.test/library/`);
    const untyped = normalizeCatalogEntry({ id: `untyped-${origin}`, name: 'ChainTransferLeft',
      glbUrl: 'ChainTransferLeft.glb', category: 'conveyor' }, `https://${origin}.test/library/`);
    const planner = { store: { getSnapshot: () => ({ catalogs: new Map([['fixture', { entries: [entry, untyped] }]]) }) } };
    const viewer = { getPlugin: (id: string) => id === 'layout-planner' ? planner : undefined, use: vi.fn() } as unknown as RVViewer;
    const features = new FeatureLoader(viewer); Object.assign(viewer, { features });
    defineDataFeatures(features);
    const ensure = vi.spyOn(features, 'ensureForComponentTypes');
    const tools = new McpSceneTools(() => viewer);
    const list = JSON.parse(await tools.queryCatalogList('catalog', '', 20));
    expect(list.find((part: { catalogId: string }) => part.catalogId === entry.id).description)
      .toBe(features.descriptionForComponentType('ChainTransferUnit'));
    expect(list.find((part: { catalogId: string }) => part.catalogId === untyped.id).description).toBeNull();
    expect(ensure).not.toHaveBeenCalled(); expect(features.isActive('chain-transfer')).toBe(false);
    const described = JSON.parse(await tools.queryCatalogDescribe(entry.id));
    expect(ensure).toHaveBeenCalledWith(['ChainTransferUnit']);
    expect(features.isActive('chain-transfer')).toBe(true);
    expect(described).toMatchObject({ behaviorType: 'ChainTransferUnit', description: features.descriptionForComponentType('ChainTransferUnit') });
    expect(described.docs?.length).toBeGreaterThan(20);
    expect(JSON.parse(await tools.queryCatalogDescribe(untyped.id))).toMatchObject({ behaviorType: null, description: null, docs: null });
  });
});
