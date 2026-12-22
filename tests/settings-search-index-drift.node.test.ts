// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import ts from 'typescript';
import { isReleased } from '../src/core/rv-release-gate';
import { FIXED_SETTINGS_SEARCH } from '../src/core/hmi/settings/settings-search-index';
const owners: Record<string, string> = {
  "src/core/hmi/settings/VisualTab.tsx": "visual",
  "src/core/hmi/settings/MouseTab.tsx": "mouse",
  "src/core/hmi/settings/SimulationTab.tsx": "simulation",
  "src/core/hmi/settings/InterfacesTab.tsx": "interfaces",
  "src/core/hmi/settings/MultiuserTab.tsx": "multiuser",
  "src/core/hmi/settings/McpTab.tsx": "mcp",
  "src/core/hmi/settings/RagStatusSection.tsx": "mcp",
  "src/core/hmi/settings/ConnectChannelRow.tsx": "mcp",
  "src/core/hmi/settings/AiSetupSection.tsx": "mcp",
  "src/core/hmi/settings/GroupsTab.tsx": "groups",
  "src/core/hmi/settings/ModelTab.tsx": "model",
  "src/core/hmi/settings/DocumentSettingsTab.tsx": "document",
  "src/core/hmi/settings/WorkfolderMigrationSection.tsx": "model",
  "src/core/hmi/settings/DevToolsTab.tsx": "devtools",
  "src/core/hmi/settings/TestsTab.tsx": "tests",
  "src/core/hmi/settings/CameraStartTab.tsx": "plugin:camera-startpos",
  "src/plugins/spacemouse-plugin.tsx": "plugin:spacemouse",
  "src/core/share/SharingSettingsTab.tsx": "plugin:share",
  // plan-2737/2741: Settings > Visual > Hierarchy, contributed by the selection-signals feature.
  "src/features/selection-signals-hierarchy-settings.tsx": "visual"
};
// No exclusions: every public SettingsSection participates in search.
const exclusions: Record<string, string> = {};
// Sections rendered and indexed only while their release gate is open (index entry gated the same way).
const gatedSections: Record<string, string> = { 'document-libraries': 'library.online-app-wide', 'visual-hierarchy': 'hierarchy.selectionSignals' };
const plugins: Record<string, string> = {
  'plugin:camera-startpos': 'src/plugins/camera-startpos-plugin.tsx',
  'plugin:spacemouse': 'src/plugins/spacemouse-plugin.tsx',
  'plugin:share': 'src/core/share/share-plugin.tsx',
};
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(`${dir}/${e.name}`) : e.name.endsWith('.tsx') ? [`${dir}/${e.name}`] : []);
}
function declaredAnchors(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(resolve(path), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const anchors: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'settingsSearch' && ts.isArrayLiteralExpression(node.initializer)) {
      for (const entry of node.initializer.elements) if (ts.isObjectLiteralExpression(entry)) {
        for (const prop of entry.properties) if (ts.isPropertyAssignment(prop) && prop.name.getText(source).replace(/["']/g, '') === 'anchor' && ts.isStringLiteral(prop.initializer)) anchors.push(prop.initializer.text);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return anchors;
}
it('every section belongs to an explicit owner and every anchor exists for that owner', () => {
  const actual: Record<string, string[]> = {};
  for (const file of files('src')) {
    const ids = [...readFileSync(file, 'utf8').matchAll(/<SettingsSection\s+id="([^"]+)"/g)].map(m => m[1]);
    for (const id of ids) {
      if (exclusions[id]) continue;
      if (gatedSections[id] && !isReleased(gatedSections[id])) continue;
      expect(owners[file], `${file}: missing owner for ${id}`).toBeDefined();
      (actual[owners[file]] ??= []).push(id);
    }
  }
  for (const owner of new Set([...Object.keys(actual), ...Object.keys(FIXED_SETTINGS_SEARCH), ...Object.keys(plugins)])) {
    const ids = actual[owner] ?? [];
    const anchors = plugins[owner] ? declaredAnchors(plugins[owner]) : (FIXED_SETTINGS_SEARCH[owner as keyof typeof FIXED_SETTINGS_SEARCH] ?? []).flatMap(e => e.anchor ? [e.anchor] : []);
    expect([...anchors].sort(), owner).toEqual([...ids].sort());
  }
  for (const reason of Object.values(exclusions)) expect(reason.length).toBeGreaterThan(0);
});
