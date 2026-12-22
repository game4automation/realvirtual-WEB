// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { mainBootAbsenceViolations } from './helpers/main-boot-sources';
import { describe, expect, it } from 'vitest';
import { readMainBootSources, mainBootOrderProblems } from './helpers/main-boot-sources';

const sources = readMainBootSources();
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const viewer = code(sources.files['src/boot/boot-viewer.ts']);
const core = code(sources.files['src/boot/boot-core-plugins.ts']);

describe('plan-2037 planner chunk boot', () => {
  it('starts dynamically after scrubbing the secret and handles early rejections', () => {
    expect(viewer).toMatch(/initFragmentSecret\(\);\s*const plannerModule = import\('\.\.\/plugins\/layout-planner'\);\s*void plannerModule\.catch\(\(\) => \{\}\);/);
    expect(sources.text).not.toMatch(/\bimport\s+(?!type\b)[^;]*\bfrom\s*['"]\.{1,2}\/plugins\/layout-planner['"]/);
    expect(sources.text).not.toMatch(/\bimport\s*['"]\.{1,2}\/plugins\/layout-planner['"]/);
  });

  it('awaits the original promise after the gates and registers after viewer/settings', () => {
    const anchors = ["const plannerModule = import('../plugins/layout-planner')", 'await loadPublishedPresets(',
      "if (__RV_TERMS_GATE__ === 'off') startAnalyticsConsent();", 'await requireHostedPassword(', 'loadedPlanner = await plannerModule;',
      'const { LayoutPlannerPlugin } = loadedPlanner;', 'const viewer = await RVViewer.create(',
      'viewer.applyVisualSettings(initialSettings);'];
    let previous = -1;
    for (const anchor of anchors) {
      const at = viewer.indexOf(anchor);
      expect(at, anchor).toBeGreaterThan(previous);
      previous = at;
    }
    expect(mainBootOrderProblems(sources, [
    ["src/boot/boot-viewer.ts","const viewer = await RVViewer.create("],
    ["src/boot/boot-core-plugins.ts",".use(new LayoutPlannerPlugin(), 'core')"],
  ])).toEqual([]);
    expect(core).toMatch(/\.use\(new OrientationGizmoPlugin\(\), 'core'\)\s*\.use\(new LayoutPlannerPlugin\(\), 'core'\)\s*\.use\(new SignalBindPlugin\(\), 'core'\)/);
  });

  it('shows import failure, wires reload and stops the main boot', () => {
    expect(viewer).toMatch(/try\s*\{\s*loadedPlanner = await plannerModule;\s*\}\s*catch \(error\)\s*\{\s*loadingRetryBtn\.onclick = \(\) => window\.location\.reload\(\);\s*loadingReloadBtn\.onclick = \(\) => window\.location\.reload\(\);\s*showLoadingError\(`Could not load the layout planner: \$\{error instanceof Error \? error\.message : String\(error\)\}`\);\s*return false;\s*\}\s*const \{ LayoutPlannerPlugin \} = loadedPlanner;\s*const viewer = await RVViewer\.create\(/);
    expect(sources.main).toContain('if (!await bootViewer(ctx)) return;');
    for (const name of ['loadingRetryBtn', 'loadingReloadBtn', 'loadingErrorDetail']) {
      expect(sources.main).toContain(`const ${name} = document.getElementById(`);
    }
    // Since the loading-overlay rework (74805cbe1) the error card is held as its classList;
    // showLoadingError must still write the detail and unhide that card.
    expect(sources.main).toContain("const errorCard = document.getElementById('loading-error')!.classList;");
    expect(sources.main).toMatch(/function showLoadingError\(detail: string\) \{[^}]*loadingErrorDetail\.textContent = detail;[^}]*errorCard\.remove\('hidden'\);/);
  });
});

it('covers forbidden boot constructs in every phase (with injection controls)', () => {
  expect(mainBootAbsenceViolations(sources, 'planner')).toEqual([]);
});
