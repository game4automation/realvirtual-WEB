// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2510 — first open of the REAL property inspector through its on-demand host.
 * Nothing is mocked: the host requests the real panel module and the panel renders the section
 * of the node that is selected. The timing of the chunk is covered by property-inspector-lazy.test.tsx.
 */

import { expect, it, onTestFinished } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { LazyPropertyInspector } from '../src/core/hmi/LazyPropertyInspector';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { getActiveAssetContext, setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { startLayoutFixture } from './helpers/start-layout-fixture';

it('opens the real inspector for the selected node on first use', async () => {
  const previousAsset = getActiveAssetContext();
  onTestFinished(() => { cleanup(); setActiveAssetContext(previousAsset); });
  const f = await startLayoutFixture();
  onTestFinished(() => f.doc.dispose());
  const path = 'Cell/Target';
  f.target.userData.realvirtual = { Zone: { DetectMode: 'Continuous' } };
  const editor = new RvExtrasEditorPlugin();
  Object.assign(editor, { _viewer: f.viewer });
  Object.assign(f.viewer, {
    getPlugin: (id: string) => id === 'rv-extras-editor' ? editor : undefined,
    bakeRegistry: { revision: 0 },
    modes: modeManagerDouble({ activeMode: 'editor' }),
    features: new FeatureLoader(f.viewer),
  });
  setActiveAssetContext({ viewer: f.viewer, doc: f.doc });
  persistCollapsed('rv-inspector-section-collapsed', `${path}:Zone`, false);
  editor.selectNode(path, true);

  render(<RVViewerProvider value={f.viewer}><LazyPropertyInspector viewer={f.viewer} /></RVViewerProvider>);
  expect(await screen.findByRole('button', { name: 'Zone', expanded: true }, { timeout: 15000 })).toBeTruthy();
});
