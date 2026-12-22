// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { resolve, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
// Frozen specifiers from 97fa31867: index.ts already depends on other plugins,
// hooks and Private modules. Only this existing set is grandfathered; never
// derive it from the working tree at test runtime or enlarge it to get green.
const existingIndexImports = new Set<string>([
  "../../core/engine/rv-random-uuid",
  "../../core/engine/rv-planner-pick-filter",
  "../../core/engine/rv-point-consumers",
  "./point-delete",
  "../../core/hmi/point-delete-view",
  "../../core/library/library-placement-notice",
  "three",
  "three",
  "../../core/engine/rv-signal-mapping-address",
  "../../core/engine/rv-bake-registry",
  "../../core/engine/rv-bake-chunk",
  "react",
  "../../core/rv-plugin",
  "../../core/rv-mode-manager",
  "./authoring-modes",
  "../../core/hmi/button-panel-sections",
  "../../core/engine/rv-scene-loader",
  "../../core/engine/rv-scene-loader",
  "../../core/rv-viewer",
  "../../core/rv-ui-plugin",
  "../../core/hmi/rv-extras-editor",
  "../../core/engine/rv-selection-manager",
  "./rv-layout-store",
  "../../core/library/library-store-singleton",
  "../../core/library/library-source-registry",
  "../../core/library/project-library-entries",
  "../../core/engine/rv-placement-pivot",
  "@rv-private/plugins/asset-editor/shared/selection-asset-resolver",
  "../../core/editor/rv-asset-document",
  "../../core/editor/active-asset-store",
  "../../core/hmi/connect-state",
  "../signal-bind/auto-bind",
  "../../core/rv-shared-types",
  "./model-cache",
  "./planner-drop-targets",
  "../../core/engine/rv-placement-instancer",
  "../../core/engine/rv-placement-integrate",
  "./ghost-manager",
  "./floor-gizmo",
  "../../core/engine/rv-group-registry",
  "./scene-mutations",
  "../../core/engine/rv-node-naming",
  "./placeholder-node",
  "./pending-geometry",
  "./pending-pulse",
  "../signal-bind/conflict-blink",
  "../../core/engine/rv-snap-point-registry",
  "../snap-point",
  "../snap-point/ghost-snap-match",
  "../snap-point/snap-magnetic-controller",
  "./planner-persistence",
  "../../core/library/library-origin",
  "../../core/library/library-project-loader",
  "../../core/project/project-store",
  "../../core/hmi/problems-store",
  "../../core/engine/rv-rigid-frame-problems",
  "../../core/hmi/layout-constants",
  "../../hooks/use-mobile-layout",
  "./three-utils",
  "../../core/hmi/ui-context-store",
  "./canvas-interaction",
  "../../core/engine/rv-mu-reconciler",
  "./multi-select-pivot",
  "./box-select-controller",
  "./box-select-hit",
  "./LayoutLibraryPanelHost",
  "./PendingLoadMessage",
  "./PlannerToolbarButtons",
  "./align/AlignPanelHost",
  "./align/align-state",
  "../signal-bind/SignalBadgeController",
  "./bbox-snap",
  "../../core/hmi/info-overlay-store",
  "../../core/hmi/scene/rv-scene-edits",
  "../../core/ops/rv-unified-ops",
  "../../core/hmi/scene/scene-store-singleton",
  "./planner-commands",
  "./planner-parametric-lifecycle",
  "../../core/hmi/rv-command-registry",
  "../../core/engine/rv-component-registry",
  "../../core/engine/rv-constants",
  "./planner-entry-pause",
  "../../core/hmi/rv-component-action-registry",
  "@mui/icons-material",
  "./cloud-types",
  "./layout-predicates",
  "../aas-link-plugin",
  "../../hooks/use-hover",
  "../../core/hmi/tooltip/tooltip-store",
  "../../core/engine/rv-mu",
  "../../core/engine/rv-missing-reference-placeholder",
  "../../core/engine/rv-asset-reference",
  "../../core/hmi/scene/rv-scene-glb-read",
  "../../core/hmi/problems-store",
  "../../core/engine/rv-parametric-component"
]);
const packages = new Set(['three', 'react', '@mui/icons-material']);
function importsOf(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(resolve(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
  const imports: string[] = [];
  function visit(node: ts.Node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) imports.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      const arg = node.arguments[0];
      expect(arg && ts.isStringLiteral(arg), 'import must be statically auditable').toBe(true);
      if (arg && ts.isStringLiteral(arg)) imports.push(arg.text);
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) imports.push(node.argument.literal.text);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return imports;
}
function permitted(file: string, specifier: string): boolean {
  if (specifier.startsWith('@rv-private/')) return false;
  if (!specifier.startsWith('.')) return packages.has(specifier);
  const target = relative(resolve(root, 'src'), resolve(dirname(resolve(root, file)), specifier)).split(sep).join('/');
  return target.startsWith('core/') || target.startsWith('plugins/layout-planner/');
}
describe('2543a imports obey plugins 2 and tier-boundary 5', () => {
  for (const name of ['planner-gesture-commit.ts', 'multi-select-pivot.ts', 'index.ts']) {
    it(name + ' introduces only core, own-plugin or existing npm imports', () => {
      const file = 'src/plugins/layout-planner/' + name;
      for (const specifier of importsOf(file)) {
        if (name === 'index.ts' && existingIndexImports.has(specifier)) continue;
        expect(permitted(file, specifier), file + ': forbidden import ' + specifier).toBe(true);
      }
    });
  }
});
