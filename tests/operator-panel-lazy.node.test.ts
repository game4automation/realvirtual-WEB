// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2285 addendum: plugins 9 / tier-boundary 7, panel code loads on demand. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dynamicSpecifiers, eagerGraphPaths, REPO_ROOT as ROOT, staticSpecifiers } from './helpers/static-import-graph';

describe('operator panel: lazy runtime and inspector editor', () => {
  const graph = eagerGraphPaths(resolve(ROOT, 'src/main.ts'));
  const source = (file: string): string => readFileSync(resolve(ROOT, file), 'utf8');

  it('walks the real startup graph and retains the small registration/presence/signal pieces', () => {
    expect(graph.length).toBeGreaterThan(100);
    for (const file of [
      'engine/rv-web-operator-panel.ts',
      'engine/rv-web-operator-panel-loader.ts',
      'engine/rv-operator-panel-signals.ts',
      'hmi/rv-web-operator-panel-field-renderer.tsx',
    ]) expect(graph.some((f) => f.endsWith(`/src/core/${file}`)), file).toBe(true);
    expect(staticSpecifiers(source('src/core/engine/rv-operator-panel-signals.ts'))).toEqual([]);
  });

  it('excludes the controller host, full validator, panel model, JSON helpers, UI and every device', () => {
    expect(graph.filter((f) => f.includes('/src/core/hmi/operator-devices/'))).toEqual([]);
    expect(graph.filter((f) => /\/rv-web-operator-panel-(host|validation)\.ts$/.test(f))).toEqual([]);
    expect(graph.filter((f) => /\/Devices\//.test(f))).toEqual([]);
  });

  it('reaches the controller host only through the presence loader dynamic import', () => {
    expect(dynamicSpecifiers(source('src/core/engine/rv-web-operator-panel-loader.ts')))
      .toContain('./rv-web-operator-panel-host');
    const runtime = eagerGraphPaths(resolve(ROOT, 'src/core/engine/rv-web-operator-panel-host.ts'));
    expect(runtime.some((f) => f.endsWith('/operator-panel-model.ts'))).toBe(true);
  });

  it('reaches the UI on first panel or inspector open, then the JSON helpers on editor open', () => {
    expect(dynamicSpecifiers(source('src/core/rv-viewer.ts')))
      .toContain('./hmi/operator-devices/WebOperatorPanelHost');
    expect(dynamicSpecifiers(source('src/core/hmi/rv-web-operator-panel-field-renderer.tsx')))
      .toContain('./operator-devices/WebOperatorPanelHost');
    const host = 'src/core/hmi/operator-devices/WebOperatorPanelHost.tsx';
    expect(dynamicSpecifiers(source(host))).toContain('./operator-panel-json-context');
    expect(dynamicSpecifiers(source(host))).toContain('./FloatingOperatorPanel');
    expect(graph.some(f => f.endsWith('/game-view.body.ts'))).toBe(false);
    const ui = eagerGraphPaths(resolve(ROOT, host));
    for (const file of ['OperatorPanel.tsx', 'EmergencyStop.tsx', 'SelectorSwitch.tsx', 'DigitalReadout.tsx']) {
      expect(ui.some((f) => f.endsWith(`/${file}`)), file).toBe(true);
    }
    expect(ui.some((f) => /\/operator-panel-(json-context|json-schema|snippets)\.ts$/.test(f))).toBe(false);
    const editor = eagerGraphPaths(resolve(ROOT, 'src/core/hmi/operator-devices/operator-panel-json-context.ts'));
    for (const file of ['operator-panel-json-schema.ts', 'operator-panel-snippets.ts']) {
      expect(editor.some((f) => f.endsWith(`/${file}`)), file).toBe(true);
    }
  });
});
