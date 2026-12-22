// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-499 §9.12 — lazy discipline of the command registry.
 *
 * Walks the STATIC import graph from `src/main.ts` (type-only imports and
 * dynamic `import()` do not count — they never put code into the entry
 * chunk) and asserts: the registry core is reachable (the open `ActionSegment`
 * is eager), the private command IMPLEMENTATIONS are not — they stay behind the
 * descriptors' `import()`. The descriptors themselves ride with their
 * consumers: the MCP bridge (itself a lazy chunk of `main.ts`) imports them
 * statically, so labels, button keys and capabilities exist before any call and
 * before the editor (measured 2026-09-26: they are not in the entry graph).
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { registrationViolations, scanCommandRegistrations, valueImports } from './helpers/command-registration-scan';
// The graph walker moved to tests/helpers/static-import-graph.ts with plan-773
// Phase 5, when the robot program export needed the same walk. One copy, so
// neither guard can drift away from what the other calls 'eager'.
import { codeBytes, eagerGraph, eagerGraphPaths, isOverBudget, norm, parseCodeSource, REPO_ROOT as ROOT } from './helpers/static-import-graph';
import BUDGETS from './bundle-budgets.json';
// @ts-expect-error -- plain Node .mjs implementation has no declarations.
import { PIN_METRIC } from '../scripts/lib/eager-metric.mjs';

/** Independent comment oracle: scan trivia gaps, keeping parser-delimited token text intact. */
function scannerCodeBytes(file: string): number {
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  const sf = parseCodeSource(file, text,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false);
  const chunks: string[] = [];
  let offset = 0;
  function visit(node: ts.Node): void {
    // JSDoc's parsed @link/type nodes belong to trivia, not to the code token stream.
    if (node.kind === ts.SyntaxKind.JSDocComment) return;
    if (node.kind <= ts.SyntaxKind.LastToken) {
      // Parse TSX as TSX, and scan only trivia gaps: a context-free full-file scan
      // would mistake JSX text, regexes and template continuations for comments.
      const start = node.kind === ts.SyntaxKind.JsxText ? node.pos : node.getStart(sf);
      scanner.setText(text, offset, start - offset);
      for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
        if (kind !== ts.SyntaxKind.SingleLineCommentTrivia && kind !== ts.SyntaxKind.MultiLineCommentTrivia) {
          chunks.push(scanner.getTokenText());
        }
      }
      chunks.push(text.slice(start, node.end));
      offset = node.end;
    }
    for (const child of node.getChildren(sf)) visit(child);
  }
  visit(sf);
  return new TextEncoder().encode(chunks.join('')).length;
}

describe('bundle: command registry lazy discipline', () => {
  it('keeps PLC pose conversions and the inspector row for gated enums out of startup (plan-2729)', () => {
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      for (const file of ['src/core/engine/rv-robot-pose-convention.ts', 'src/core/hmi/rv-field-row.tsx']) {
        expect(paths.includes(norm(resolve(ROOT, file))), entry + ': ' + file).toBe(false);
      }
    }
  });

  it('keeps motion FK convention selection behind the blend and kernel loaders (LOP 887)', () => {
    const selector = norm(resolve(ROOT, 'src/core/engine/rv-motion-joint-chain.ts'));
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      expect(eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC }).includes(selector), entry).toBe(false);
    }
    expect(eagerGraphPaths(resolve(ROOT, 'src/core/engine/rv-ik-path-blend.ts'), { metric: PIN_METRIC })).toContain(selector);
  });
  it('loads reference gesture handling only on interaction (LOP #882)', () => {
    const paths = eagerGraphPaths(resolve(ROOT, 'src/main.ts'), { metric: PIN_METRIC });
    for (const file of ['reference-drag.ts', 'node-link-drag-store.ts', 'ReferencePickerRow.tsx']) {
      expect(paths.includes(norm(resolve(ROOT, `src/core/hmi/${file}`)))).toBe(false);
    }
    expect(paths.includes(norm(resolve(ROOT, 'src/core/hmi/reference-drag-entry.ts')))).toBe(true);
  });

  it('keeps standard material-flow behaviors, their lifecycle and diagnostics outside startup (plan-2667)', () => {
    // These absence checks cover the full import graph, including split files.
    // Use includes/toBe(false), as below, so the text-guard inventory does not
    // attribute graph results to source-text reads of every named target.
    const bodies = ['conveyor', 'turntable', 'chain-transfer', 'overhead-conveyor', 'source', 'sink', 'library-component-diagnose'];
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      for (const id of bodies) expect(paths.includes(norm(resolve(ROOT, `src/features/${id}.body.ts`)))).toBe(false);
      for (const name of ['Conveyor', 'Turntable', 'ChainTransfer', 'OverheadConveyor', 'PickPlaceStationExample']) {
        expect(paths.includes(norm(resolve(ROOT, `src/behaviors/${name}.ts`)))).toBe(false);
      }
      // engine-owned, plan-2667 D9 alpha: the shells stay in the eager glob of
      // behaviors.ts, so they are eager exactly where the BehaviorManager is (an
      // entry without it, e.g. the embed, has no behaviors at all); feature bodies stay absent.
      const withManager = paths.includes(norm(resolve(ROOT, 'src/core/behaviors.ts')));
      if (entry === 'src/core/rv-viewer.ts') expect(withManager, 'the viewer owns the BehaviorManager').toBe(true);
      for (const name of ['Source', 'Sink']) {
        expect(paths.includes(norm(resolve(ROOT, `src/behaviors/${name}.ts`))), `${entry}: ${name} shell`).toBe(withManager);
      }
      expect(paths.includes(norm(resolve(ROOT, 'src/features/material-flow-behavior-plugin.ts')))).toBe(false);
    }
    const conveyor = eagerGraphPaths(resolve(ROOT, 'src/features/conveyor.body.ts'), { metric: PIN_METRIC });
    expect(conveyor).toContain(norm(resolve(ROOT, 'src/behaviors/Conveyor.ts')));
    expect(conveyor.includes(norm(resolve(ROOT, 'src/behaviors/Turntable.ts')))).toBe(false);
  });
  // plan-2563: these are import-graph walks, not source-text reads. The walk follows every
  // file an entry was split into, so they are written like the other graph checks in this
  // file (`.includes(...)).toBe(false)`), not as text absence guards over the entry file.
  it('keeps PLC deploy persistence and transient-share reporting behind command dispatch (plan-2563)', () => {
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      expect(paths.includes(norm(resolve(ROOT, 'src/core/hmi/plc-deploy-result.ts'))), entry).toBe(false);
    }
    expect(readFileSync(resolve(ROOT, 'src/core/hmi/des-plc-commands.ts'), 'utf8'))
      .toContain("import('./plc-deploy-result')");
  });

  it('keeps start-layout authoring and application behind command, feature and inspector loaders (plan-2563)', () => {
    const lazyModules = [
      'src/core/engine/rv-start-layout-source.ts',
      'src/core/engine/rv-web-start-layout-apply.ts',
      'src/core/engine/rv-web-start-layout-capture.ts',
      'src/core/hmi/web-start-layout-command-impl.ts',
      'src/core/hmi/scene-settings-command-impl.ts',
      'src/core/hmi/model-settings/model-settings-entries.ts',
      'src/core/hmi/model-settings/ModelSettingsGroup.tsx',
      'src/core/hmi/rv-scene-settings-authoring-registrations.ts',
      'src/features/web-start-layout.body.ts',
    ];
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      for (const file of lazyModules) expect(paths.includes(norm(resolve(ROOT, file))), `${entry}: ${file}`).toBe(false);
    }
    expect(eagerGraphPaths(resolve(ROOT, 'src/main.ts'), { metric: PIN_METRIC }))
      .toContain(norm(resolve(ROOT, 'src/features/web-start-layout.register.ts')));
    const feature = eagerGraphPaths(resolve(ROOT, 'src/features/web-start-layout.body.ts'), { metric: PIN_METRIC });
    expect(feature).toContain(norm(resolve(ROOT, 'src/core/engine/rv-web-start-layout-apply.ts')));
    const command = eagerGraphPaths(resolve(ROOT, 'src/core/hmi/web-start-layout-command-impl.ts'), { metric: PIN_METRIC });
    for (const file of ['rv-web-start-layout-apply.ts', 'rv-web-start-layout-capture.ts']) {
      expect(command).toContain(norm(resolve(ROOT, `src/core/engine/${file}`)));
    }
  });

  it('keeps the new MU command, free/group hand mover and gizmo outside the eager graph', () => {
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts', 'src/plugins/mu-interaction-plugin.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry));
      for (const file of ['rv-mu-move-command.ts', 'rv-hand-move-mu.ts', 'rv-hand-move-mu-gizmo.ts'])
        expect(paths.some(path => path.endsWith(`/core/engine/${file}`)), `${entry}: ${file}`).toBe(false);
    }
  });

  it('keeps CONNECT registration UI, presentation text and polling off startup', () => {
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      for (const suffix of ['src/core/hmi/RegisterConnectCard.tsx', 'src/core/hmi/license-presentation.ts', 'src/core/hmi/use-pending-license-poll.ts']) {
        expect(paths.some(file => file.endsWith(suffix)), `${entry}: ${suffix}`).toBe(false);
      }
    }
  });
  const graph = eagerGraphPaths(resolve(ROOT, 'src/main.ts'), { metric: PIN_METRIC });
  const has = (suffix: string): boolean => graph.some((f) => f.endsWith(suffix));

  it('eager command-registration modules carry data only', () => {
    // plan-2765: frozen from scanCommandRegistrations(graph) at 859f349c5.
    // Remove obsolete rows and imports. Never add new exceptions here.
    const LEGACY_COMMAND_REGISTRATION_MODULES = {
      'core/diagnostics/diagnose-command-descriptors.ts': ['../hmi/rv-command-registry'],
      'core/diagnostics/rv-diagnostics-command.ts': ['../hmi/rv-command-registry'],
      'core/hmi/camera-commands.ts': ['./rv-command-registry'],
      'core/hmi/connect-commands.ts': [
        './connect-document-lease', './connect-state', './connect-write-gate-store', './connect-write-seat',
        './layout-constants', './license-store', './rv-command-registry', './usage-gate',
      ],
      'core/hmi/connection-commands.ts': ['./rv-command-registry'],
      'core/hmi/des-plc-commands.ts': ['../plc-control', '../rv-view-lock-policy', './rv-command-registry'],
      'core/hmi/des-run-commands.ts': ['./rv-command-registry'],
      'core/hmi/library-selector-command-descriptors.ts': ['../rv-release-gate', './rv-command-registry'],
      'core/hmi/movable-command-descriptors.ts': ['../rv-release-gate', './rv-command-registry'],
      'core/hmi/overlay-command.ts': ['./rv-command-registry'],
      'core/hmi/reference-store-address-commands.ts': [
        '../engine/rv-reference-integrate-read-only', './rv-command-registry',
      ],
      'core/hmi/selection-commands.ts': ['./rv-command-registry'],
      'core/hmi/solidcraft-command-descriptors.ts': ['../editor/rv-editor-guard-core', './rv-command-registry'],
      'core/hmi/sound-preview-command.ts': ['./rv-command-registry'],
      'core/hmi/ui-panel-commands.ts': ['./rv-command-registry', './web-start-layout-commands'],
      'core/hmi/view-commands.ts': [
        '../editor/rv-editor-guard-core', '../engine/rv-raytraced-hook', '../rv-release-gate', '../rv-render-modes',
        './ai-click-choreography-store', './environment-scenes', './render-mode-controller',
        './rv-command-registry', './sound-preview-command', './sound-settings-store', './visual-presets',
      ],
      'core/hmi/web-start-layout-commands.ts': ['./rv-command-registry', './rv-component-action-registry'],
      'core/rv-feature-loader.ts': [
        './export/rv-export-provider', './hmi/problems-store', './import/rv-import-formats', './rv-chunk-import',
        './rv-feature-load-state', './rv-memoize-async', './rv-release-gate',
      ],
      'core/rv-plugin-context.ts': [
        './engine/rv-behavior-modifier-facade', './engine/rv-error-visual', './engine/rv-follower-flag',
        './engine/rv-script-trust', './engine/rv-signal-store', './engine/rv-status-outline',
        './facades/camera-facade', './facades/controls-facade', './facades/hand-move-facade',
        './facades/scene-facade', './facades/sim-loop-facade', './facades/transport-facade',
        './hmi/rv-command-registry', './overlay-visibility-store', './rv-capability-registry', './rv-tick-stages',
        './rv-view-boot', './rv-view-lock-policy', 'three',
      ],
      'core/share/share-commands.ts': [
        '../hmi/rv-command-registry', '../hmi/usage-gate', './rv-share-setting', './rv-share-store',
        './share-dialog-store',
      ],
      'plugins/mu-interaction-plugin.ts': [
        '../core/engine/rv-canvas-pointer-tools', '../core/engine/rv-hand-move-cursor',
        '../core/engine/rv-hand-move-readiness', '../core/engine/rv-mu-manipulation',
        '../core/engine/rv-mu-reconciler', '../core/engine/rv-selection-manager',
        '../core/hmi/rv-command-registry', '../core/rv-editable-target', '../core/rv-release-gate', 'three',
      ],
      'plugins/path-network/path-network-commands.ts': [
        '../../core/engine/rv-path-block', '../../core/engine/rv-path-blocks', '../../core/engine/rv-path-edit',
        '../../core/engine/rv-path-network-ops', '../../core/engine/rv-path-stub-dock',
        '../../core/fleet/scene/fleet-authoring-source', '../../core/hmi/rv-command-registry',
        '../../core/hmi/rv-edit-target', '../../core/ops/rv-document', '../path-visualizer-plugin',
        './path-network-dock', './path-network-scene', './path-network-signal', './path-network-validation',
      ],
      'plugins/planning-parameters/planning-command-descriptors.ts': ['../../core/hmi/rv-command-registry'],
      'plugins/sim-controller/sim-commands.ts': [
        '../../core/engine/rv-asset-reference', '../../core/engine/rv-axis-ownership',
        '../../core/engine/rv-connection-mode', '../../core/engine/rv-connection-mode-resolve',
        '../../core/engine/rv-constants', '../../core/engine/rv-drive-lookup',
        '../../core/engine/rv-follower-flag', '../../core/engine/rv-node-registry',
        '../../core/engine/rv-placement-instancer', '../../core/engine/rv-signal-store',
        '../../core/engine/rv-speed-override', '../../core/hmi/connect-write-seat-refusal',
        '../../core/hmi/rv-command-registry', '../../core/hmi/rv-component-action-registry',
        '../../core/hmi/rv-run-lease', '@mui/icons-material',
      ],
      'plugins/variants/variant-command-descriptors.ts': [
        '../../core/hmi/rv-command-registry', '../../core/rv-view-lock-policy',
      ],
    };
    const constants = ['core/engine/rv-reference-integrate-read-only.ts'];
    for (const name of constants) {
      const file = resolve(ROOT, 'src', name);
      expect(valueImports(parseCodeSource(file, readFileSync(file, 'utf8'), ts.ScriptKind.TS)), name).toEqual([]);
    }
    const allowed = ['core/hmi/rv-command-registry.ts', 'core/rv-release-gate.ts', ...constants];
    const current = scanCommandRegistrations(graph);
    const errors = registrationViolations(graph, current, LEGACY_COMMAND_REGISTRATION_MODULES, allowed);
    if (errors.length) {
      throw new Error([...errors, 'Detected command registrations:', JSON.stringify(current, null, 2)].join('\n'));
    }
  }, 60_000); // AST scan of every eager module needs more than the default 5 s on a busy host.

  it('keeps notice dismissal outside startup', () => {
    for (const file of [
      'src/core/hmi/scene/rv-scene-sync-dismiss.ts',
      'src/core/storage/rv-persistence-dismiss.ts',
    ]) expect(has(file), file).toBe(false);
  });

  it('the DES toolbar body stays outside startup', () => {
    for (const file of [
      'src/plugins/sim-controller/DESControllerToolbar.tsx',
      'src/plugins/sim-controller/des-kpi-defs.ts',
      'src/core/material-flow/rv-run-history-store.ts',
      'src/plugins/sim-controller/DesExperimentsButton.tsx',
      // plan-2695 P2: the clock opener loads with the mode:des workspace.
      'src/plugins/sim-controller/des-clock-window.ts',
    ]) expect(has(file), file).toBe(false);
    // Command discovery stays synchronous via boot-load-model before first render.
    for (const file of [
      'src/core/hmi/des-run-commands.ts',
      'src/core/hmi/des-plc-commands.ts',
    ]) expect(has(file), file).toBe(true);
  });

  it('render idle dispatch keeps collision implementations outside startup (plan-2542)', () => {
    const renderLoop = 'src/core/viewer/rv-viewer-render-loop.ts';
    const idleHooks = 'src/core/rv-render-idle-hooks.ts';
    expect(has(renderLoop)).toBe(true);
    expect(has(idleHooks)).toBe(true);
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts', renderLoop]) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      expect(paths.filter(file => /\/src\/core\/engine\/rv-collision-(?:kernel-port|narrowphase|tri-tri|manager)\.ts$/.test(file)), entry).toEqual([]);
    }
    // Eager collision marker/registrar leaves are intentional, but the render
    // loop must not reach any collision module, even through an indirect import.
    const renderPaths = eagerGraphPaths(resolve(ROOT, renderLoop), { metric: PIN_METRIC });
    expect(renderPaths.filter(file => /\/src\/core\/engine\/rv-collision-.*\.ts$/.test(file))).toEqual([]);
    expect(eagerGraphPaths(resolve(ROOT, idleHooks), { metric: PIN_METRIC })).toEqual([norm(resolve(ROOT, idleHooks))]);
    // The existing on-demand feature still brings the port and installs its hook.
    const collision = eagerGraphPaths(resolve(ROOT, 'src/features/collision.body.ts'), { metric: PIN_METRIC });
    expect(collision).toContain(norm(resolve(ROOT, 'src/core/engine/rv-collision-kernel-port.ts')));
    expect(collision).toContain(norm(resolve(ROOT, idleHooks)));
  });

  it('keeps the blueprint validator and its contour service on demand', () => {
    expect(has('src/core/engine/rv-parametric-blueprint.ts')).toBe(false);
    expect(has('src/core/engine/rv-blueprint-contour.ts')).toBe(false);
  });

  it('ToolSocket authoring loads with the private component feature', () => {
    for (const file of ['rv-robot-tool-socket-inspector-registration.tsx', 'rv-robot-tool-socket-field-renderer.tsx', 'rv-robot-tool-socket-rule.ts']) {
      expect(has('src/core/hmi/' + file), file).toBe(false);
    }
    expect(has('src/core/engine/rv-field-candidate-checks.ts')).toBe(false);
  });

  it('the inspector header has no RobotIK readout or ToolSocket renderer dependency', () => {
    const inspector = readFileSync(resolve(ROOT, 'src/core/hmi/rv-property-inspector.tsx'), 'utf8');
    expect(inspector).not.toContain('ActiveTcpReadout');
    expect(inspector).not.toContain('rv-robot-tool-socket-field-renderer');
    expect(inspector).not.toMatch(/type\s*===\s*['"]RobotIK['"]/);
  });

  it('robot hover, active paths, menu, Teach and goTo remain behind the RobotIK feature', () => {
    expect(has('src/features/robot-quick-program.register.ts')).toBe(true);
    expect(has('src/core/engine/rv-robot-tools-port.ts')).toBe(true);
    for (const file of ['features/robot-quick-program.body.ts', 'core/engine/rv-robot-hover-context.ts',
      'core/engine/rv-robot-active-path.ts', 'core/hmi/robot-hover-menu.ts', 'core/hmi/robot-teach.ts',
      'core/hmi/robot-quick-commands.ts', 'core/hmi/robot-path-command-descriptors.ts', 'core/hmi/robot-document-writer.ts', 'core/hmi/robot-point-insert.ts',
      'core/engine/rv-robot-jog.ts', 'core/hmi/robot-jog-command.ts']) expect(has(`src/${file}`), file).toBe(false);
    const feature = eagerGraphPaths(resolve(ROOT, 'src/features/robot-quick-program.body.ts'), { metric: PIN_METRIC });
    expect(feature.some(f => f.endsWith('src/plugins/mcp-bridge/rv-mcp-robot-tools.ts'))).toBe(false);
  });

  it('plan-2404 Phase 2c: the robot-motion epoch writers load with the RobotIK feature; only the port type is eager', () => {
    // tier-boundary 7: acquire/release/retire live in a lazy module the feature body (and the lazy manual-motion
    // lifecycle) imports. The eager core (follower, IK path, reset phases) reaches them only through robotTools.
    expect(has('src/core/engine/rv-robot-motion-epoch.ts')).toBe(false);
    const feature = eagerGraphPaths(resolve(ROOT, 'src/features/robot-quick-program.body.ts'), { metric: PIN_METRIC });
    expect(feature.some(f => f.endsWith('src/core/engine/rv-robot-motion-epoch.ts'))).toBe(true);
    // Literal paths in const bindings, one expect per file: the source-text guard inventory attributes each absence
    // to its own target (a loop variable is unresolvable and would be attributed to every target of this file).
    const epochFreeFollowerSrc = readFileSync(resolve(ROOT, 'src/core/engine/rv-drive-follow-position.ts'), 'utf8');
    expect(epochFreeFollowerSrc).not.toMatch(/from '[./]*(?:core\/engine\/)?rv-robot-motion-epoch'/);
    const epochFreeIkPathSrc = readFileSync(resolve(ROOT, 'src/core/engine/rv-ik-path.ts'), 'utf8');
    expect(epochFreeIkPathSrc).not.toMatch(/from '[./]*(?:core\/engine\/)?rv-robot-motion-epoch'/);
    const epochFreeSimulationSrc = readFileSync(resolve(ROOT, 'src/core/viewer/rv-viewer-simulation.ts'), 'utf8');
    expect(epochFreeSimulationSrc).not.toMatch(/from '[./]*(?:core\/engine\/)?rv-robot-motion-epoch'/);
  });

  it('coupled IKPath runtime and home authoring stay behind the existing RobotTools feature', () => {
    const lazy = ['core/engine/rv-ik-path-workobject.ts', 'core/hmi/rv-workobject-home-rule.ts',
      'core/engine/rv-ik-path-workobject-chain.ts', 'core/hmi/ik-path-workobject-home-command.ts',
      'core/hmi/rv-robot-field-editors.tsx', 'core/engine/rv-coordinate-utils-authoring.ts'];
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      for (const file of lazy) expect(paths.some(path => path.endsWith('/src/' + file)), entry + ': ' + file).toBe(false);
    }
    const feature = eagerGraphPaths(resolve(ROOT, 'src/features/robot-quick-program.body.ts'), { metric: PIN_METRIC });
    for (const file of lazy) expect(feature.some(path => path.endsWith('/src/' + file)), file)
      .toBe(file !== 'core/hmi/ik-path-workobject-home-command.ts');
    expect(readFileSync(resolve(ROOT, 'src/features/robot-quick-program.register.ts'), 'utf8')).toContain('component:IKPath');
  });

  it('point refusal stays eager while point command bodies stay on demand', () => {
    const deleteGraph = eagerGraphPaths(resolve(ROOT, 'src/core/hmi/ik-point-delete.ts'), { metric: PIN_METRIC });
    expect(deleteGraph.some(file => file.endsWith('src/core/hmi/robot-point-refusal.ts'))).toBe(true);
    for (const file of ['src/core/engine/rv-ik-config-policy.ts', 'src/core/hmi/robot-point-policy.ts',
      'src/core/hmi/robot-point-commands.ts', 'src/core/hmi/robot-point-command-tools.ts',
      'src/core/hmi/robot-point-pose.ts', 'src/core/hmi/robot-point-external.ts', 'src/core/hmi/robot-point-solution-authority.ts',
      'src/core/hmi/robot-point-toolbar.ts', 'src/core/hmi/robot-point-edit-command.ts', 'src/plugins/mcp-bridge/rv-mcp-robot-tools.ts']) {
      expect(has(file), file).toBe(false);
      expect(deleteGraph.some(path => path.endsWith(file)), file).toBe(false);
    }
  });

  it('scene field edit and undo handlers load on demand (plan-2410)', () => {
    expect(has('/core/engine/rv-reference-context.ts')).toBe(true);
    expect(has('/core/hmi/scene/rv-scene-field-executors.ts')).toBe(false);
  });

  it('Transparency keeps only its declaration and identity hooks eager in both hosts', () => {
    expect(has('src/features/transparency.register.ts')).toBe(true);
    expect(has('src/core/engine/rv-material-layer-hooks.ts')).toBe(true);
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      for (const suffix of ['src/features/transparency.body.ts', 'src/core/engine/rv-transparency.ts',
        'src/core/engine/rv-transparency-manager.ts', 'src/core/engine/rv-material-base.ts',
        'src/core/engine/rv-authored-materials.ts']) {
        expect(paths.some((f) => f.endsWith(suffix)), `${entry}: ${suffix}`).toBe(false);
      }
    }
  });

  it('settings panel and search stay outside startup', () => {
    for (const suffix of ['src/core/hmi/SettingsPanel.tsx', 'src/core/hmi/settings-nav.tsx', 'src/core/hmi/settings/settings-search.ts', 'src/core/hmi/settings/settings-search-index.ts']) expect(has(suffix), suffix).toBe(false);
    expect(has('src/core/hmi/settings-tab-store.ts')).toBe(true);
  });

  it('the property inspector is an on-demand chunk; only its host and boot registrations start eager (plan-2510)', () => {
    // The panel and what only it needs (measured 2026-11-23: 33 files, 291_900 B of source).
    for (const suffix of ['src/core/hmi/rv-property-inspector.tsx', 'src/core/hmi/rv-component-section.tsx',
      'src/core/hmi/rv-field-row.tsx', 'src/plugins/signal-bind/InlineSignalSlots.tsx',
      'src/core/hmi/rv-plc-signal-inspector.tsx', 'src/core/hmi/rv-add-component-section.tsx']) {
      expect(has(suffix), `${suffix} leaked into startup`).toBe(false);
    }
    expect(has('src/core/hmi/LazyPropertyInspector.tsx')).toBe(true);
    expect(has('src/core/hmi/rv-inspector-boot-registrations.ts')).toBe(true);
    // Both mount points go through the host, and the host reaches the panel by import() only.
    const read = (file: string): string => readFileSync(resolve(ROOT, file), 'utf8');
    for (const mount of ['src/core/hmi/TopBar.tsx', 'src/core/hmi/MobileSelectionSheet.tsx']) {
      expect(read(mount), mount).toContain("from './LazyPropertyInspector'");
    }
    expect(read('src/core/hmi/LazyPropertyInspector.tsx')).toMatch(/import\('\.\/rv-property-inspector'\)/);
    // Startup code that is reached by import() at boot must not pull the panel either: the private
    // display wall is registered at startup and writes fields through the leaf (Codex review 23.11.).
    const leaf = eagerGraphPaths(resolve(ROOT, 'src/core/hmi/rv-inspector-update-field.ts'), { metric: PIN_METRIC });
    expect(leaf.some((f) => f.endsWith('/core/hmi/rv-property-inspector.tsx') || f.endsWith('/core/hmi/rv-component-section.tsx'))).toBe(false);
    const wallRegister = resolve(ROOT, '../realvirtual-WebViewer-Private~/src/features/display-wall.register.ts');
    if (existsSync(wallRegister)) {
      const wall = eagerGraphPaths(wallRegister, { metric: PIN_METRIC });
      expect(wall.length).toBeGreaterThan(5);
      expect(wall.some((f) => f.endsWith('/core/hmi/rv-property-inspector.tsx') || f.endsWith('/core/hmi/rv-component-section.tsx'))).toBe(false);
    }
    // The boot registrations stay thin: no panel module behind them.
    const registrations = eagerGraphPaths(resolve(ROOT, 'src/core/hmi/rv-inspector-boot-registrations.ts'), { metric: PIN_METRIC });
    expect(registrations.some((f) => f.endsWith('/core/hmi/rv-component-section.tsx') || f.endsWith('/core/hmi/rv-property-inspector.tsx'))).toBe(false);
  });

  it('CONNECT operations and defaults stay outside all startup entries (plan-2364 Phase 3c)', () => {
    const forbidden = ['connect-store.ts', 'connect-config-ops.ts', 'connect-signal-ops.ts', 'connect-profiles.ts'];
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      expect(paths.includes(norm(resolve(ROOT, 'src/core/import/rv-plc-automap.ts'))), entry + ' imports rv-plc-automap.ts').toBe(false);
      for (const file of forbidden) {
        expect(paths.some(path => path.endsWith('/core/hmi/' + file)), entry + ' imports ' + file).toBe(false);
      }
    }
  });

  it('MU test ownership and command implementations stay lazy', () => {
    for (const suffix of [
      'src/core/engine/rv-test-scope-mu.ts',
      'src/core/engine/rv-mu-list-command.ts',
      'src/core/testing/mu-spawn-command.ts',
    ]) expect(has(suffix), `${suffix} leaked into startup`).toBe(false);
  });

  it('test bootstrap, policy and runner stay outside startup', () => {
    for (const file of [
      'test-commands-bootstrap.ts', 'test-run-command-descriptors.ts', 'test-run-commands.ts',
      'rv-test-runner.ts', 'rv-test-report.ts', 'rv-test-case-policy.ts',
    ]) expect(has(`src/core/testing/${file}`), `${file} leaked into startup`).toBe(false);
  });

  it('component field constraints and metadata resolution stay outside startup', () => {
    expect(has('src/core/engine/rv-schema-value-audit.ts')).toBe(false);
    expect(has('src/core/engine/rv-string-constraint-index.mjs')).toBe(false);
    expect(has('src/core/engine/rv-component-schema-fields.ts')).toBe(false);
    expect(has('src/core/engine/rv-field-meta.ts')).toBe(false);
    expect(has('src/core/hmi/rv-field-visibility.ts')).toBe(false);
  });

  it('field tooltip content stays behind hover/focus loading', () => {
    // Since plan-2510 the tooltip host leaves startup with the inspector chunk that mounts it;
    // inside that chunk the content still loads on hover/focus only.
    expect(has('src/core/hmi/LazyFieldTooltip.tsx')).toBe(false);
    expect(has('src/core/hmi/rv-field-tooltip.tsx')).toBe(false);
    const host = eagerGraphPaths(resolve(ROOT, 'src/core/hmi/LazyFieldTooltip.tsx'), { metric: PIN_METRIC });
    expect(host.some((f) => f.endsWith('/core/hmi/rv-field-tooltip.tsx'))).toBe(false);
    const panel = eagerGraphPaths(resolve(ROOT, 'src/core/hmi/rv-property-inspector.tsx'), { metric: PIN_METRIC });
    expect(panel.some((f) => f.endsWith('/core/hmi/LazyFieldTooltip.tsx'))).toBe(true);
    expect(panel.some((f) => f.endsWith('/core/hmi/rv-field-tooltip.tsx'))).toBe(false);
  });

  it('walks a real graph', () => {
    expect(graph.length).toBeGreaterThan(100);
  });

  it('asset GLB export stays on demand', () => {
    expect(has('src/core/editor/rv-asset-glb-export.ts')).toBe(false);
  });

  it('export activation and document export dialogs stay behind explicit requests (plan-2652)', () => {
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      for (const file of [
        'src/core/export/rv-export-activation.ts',
        'src/core/hmi/scene/document-file-export-presentation.ts',
        'src/core/hmi/scene/DocumentGlbExportDialog.tsx',
        'src/core/hmi/scene/DocumentFileExportDialogs.tsx',
      ]) expect(paths.includes(norm(resolve(ROOT, file))), `${entry}: ${file}`).toBe(false);
    }
  });

  it('the exporter delivery loader imports only the shared chunk recovery leaf', () => {
    const paths = eagerGraphPaths(resolve(ROOT, 'src/core/editor/rv-asset-glb-export-loader.ts'), { metric: PIN_METRIC });
    expect(paths.map(path => path.slice(norm(ROOT).length + 1)).sort()).toEqual([
      'src/core/editor/rv-asset-glb-export-loader.ts',
      'src/core/rv-chunk-import.ts',
    ]);
    expect(has('src/core/rv-feature-loader.ts')).toBe(true);
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      expect(eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC }).some(path => path.endsWith('/src/core/editor/rv-asset-glb-export.ts')), entry).toBe(false);
    }
  });

  it('keeps NVL parsing, export generation and command implementation behind import()', () => {
    for (const file of ['import/codesys-nvl.ts', 'import/codesys-gvl-export.ts', 'import/codesys-gvl-serializer.ts', 'hmi/connect-nvl-export-command.ts']) {
      expect(has(`src/core/${file}`), file).toBe(false);
    }
  });

  it('placement switch queues, reconstruction and write guards load only for edits', () => {
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      for (const file of ['rv-placement-switch.ts', 'rv-placement-switch-reset.ts', 'rv-placement-switch-host.ts', 'rv-placement-observers.ts',
        'placement-write-guards.ts', 'placement-enabled-command-impl.ts',
        'rv-param-placement.ts', 'rv-param-placement-check.ts', 'rv-param-placement-refs.ts',
        'rv-mechanism-path.ts', 'rv-mechanism-trajectory.ts']) {
        expect(paths.some(path => path.endsWith('/' + file)), `${entry} imports ${file}`).toBe(false);
      }
    }
    expect(has('src/core/engine/rv-placement-enabled.ts')).toBe(true);
  });

  it('socket commands, reconciliation, suggestions and editors load on demand (plan-2308)', () => {
    for (const suffix of [
      'src/core/engine/rv-placement-sockets.ts',
      'src/core/engine/rv-socket-problems.ts',
      'src/core/editor/rv-socket-leaf-guard.ts',
      'src/core/editor/rv-socket-leaf-preflight.ts',
      'src/core/connect/rv-snap-query.ts',
      'src/core/hmi/rv-asset-socket-field-renderer.tsx',
      'src/core/hmi/rv-string-list-editor.tsx',
      'src/plugins/layout-planner/planner-socket-commands.ts',
      'src/plugins/layout-planner/planner-sockets.ts',
      'src/plugins/snap-point/library-snap-index.ts',
    ]) expect(has(suffix), `${suffix} leaked into startup`).toBe(false);
    // Bake-time socket claims and the inspector registration remain discoverable.
    expect(has('src/core/engine/rv-component-registry.ts')).toBe(true);
    expect(has('src/core/engine/rv-placement-instancer.ts')).toBe(true);
    expect(has('src/core/engine/rv-socket-content.ts')).toBe(true);
    expect(has('src/core/hmi/rv-asset-socket-field.tsx')).toBe(true);
    for (const suffix of ['planner-sockets.ts', 'planner-socket-commands.ts']) {
      const commands = eagerGraphPaths(resolve(ROOT, `src/plugins/layout-planner/${suffix}`), { metric: PIN_METRIC });
      expect(commands.some(f => f.endsWith('/src/plugins/layout-planner/index.ts'))).toBe(false);
    }
  });

  it('multiuser registration stays eager and its session/applier bodies stay on demand for every model', () => {
    expect(has('src/features/multiuser.register.ts')).toBe(true);
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const paths = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      // Follower mode is a reload boot: the follower-resume modules no longer exist.
      expect(paths.some(path => path.includes('/multiuser/follower-resume/')), `${entry} imports follower-resume`).toBe(false);
      for (const suffix of ['src/features/multiuser.body.ts', 'src/plugins/multiuser-plugin.ts',
        'src/core/multiuser/rv-mu-follower-applier.ts', 'src/core/multiuser/rv-mu-broadcast-transport.ts',
        'src/core/engine/rv-follower-mode.ts', 'src/core/engine/rv-preplaced-state.ts',
        'src/core/hmi/MultiuserJoinDialog.tsx', 'src/core/hmi/MultiuserPanel.tsx', 'src/core/multiuser/rv-follower-navigation.ts',
        'src/core/multiuser/rv-mu-join-gate.ts']) {
        expect(paths.some(path => path.endsWith(suffix)), `${entry} eagerly imports ${suffix}`).toBe(false);
      }
    }
    expect(has('src/core/hmi/MultiuserButton.tsx')).toBe(true);
    expect(has('src/core/engine/rv-follower-flag.ts')).toBe(true);
    const body = eagerGraphPaths(resolve(ROOT, 'src/features/multiuser.body.ts'), { metric: PIN_METRIC });
    for (const suffix of ['src/core/engine/rv-follower-mode.ts', 'src/core/engine/rv-preplaced-state.ts',
      'src/core/multiuser/rv-mu-follower-applier.ts']) {
      expect(body.some(path => path.endsWith(suffix)), `multiuser activation must load ${suffix}`).toBe(true);
    }
    const demo = readFileSync(resolve(ROOT, 'src/plugins/models/DemoRealvirtualWeb/index.ts'), 'utf8');
    expect(demo).not.toContain('MultiuserPlugin');
  });

  it('parametric generation, consent and variant eviction remain outside startup', () => {
    for (const suffix of ['rv-parametric-cache-bake.ts', 'rv-parametric-consent.ts', 'rv-parametric-problems.ts']) {
      expect(has('/' + suffix), `startup eagerly imports ${suffix}`).toBe(false);
    }
    const cache = readFileSync(resolve(ROOT, 'src/core/engine/rv-model-cache.ts'), 'utf8');
    expect(cache).toContain("await import('./rv-parametric-cache-bake')");
  });

  it('overlay controls keep their descriptor eager and their implementation/session table lazy', () => {
    expect(has('src/core/hmi/overlay-command.ts')).toBe(true);
    for (const entry of ['src/main.ts', 'src/core/hmi/TopBar.tsx', 'src/core/hmi/GroupsListContent.tsx', 'src/core/hmi/overlay-command-impl.ts']) {
      const reachable = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      expect(reachable.some(f => f.endsWith('src/core/hmi/session-overlay-commands.ts')), entry).toBe(false);
      if (!entry.endsWith('overlay-command-impl.ts')) {
        expect(reachable.some(f => f.endsWith('src/core/hmi/overlay-command-impl.ts')), entry).toBe(false);
      }
    }
  });

  it('document credential components and their UI remain behind the feature loader', () => {
    for (const suffix of ['training.body.ts', 'rv-training-lock.ts', 'training-lock-runtime.ts',
      'training-lock-field-renderers.tsx', 'TeacherUnlockDialog.tsx', 'StudentScenarioPicker.tsx']) {
      expect(has('/' + suffix), `startup eagerly imports ${suffix}`).toBe(false);
    }
  });

  it('keeps fragment scrubbing eager and credential and password-gate bodies on demand', () => {
    expect(has('/password-gate-state.ts')).toBe(true);
    expect(has('/rv-fragment-tokens.ts')).toBe(true);
    expect(has('/password-gate-body.tsx')).toBe(false);
    expect(has('/rv-credential-hash.ts')).toBe(false);
    expect(has('/rv-crypto-format.ts')).toBe(true);
    expect(has('/rv-crypto-utils.ts')).toBe(false);
  });

  it('keeps struct-list field descriptors eager and authoring bodies on demand', () => {
    expect(has('/rv-struct-list-field-descriptors.tsx')).toBe(true);
    expect(has('/rv-struct-list-field-renderer.tsx')).toBe(false);
    expect(has('/LazyReferencePickerRow.tsx')).toBe(true);
    expect(has('/ReferencePickerRow.tsx')).toBe(false);
    expect(has('/rv-ik-path-field-renderer.tsx')).toBe(true);
    expect(has('/rv-ik-path-field-renderer.body.tsx')).toBe(false);
    expect(has('/rv-robot-field-editors.tsx')).toBe(false);
  });

  it('loads SceneSettings authoring with its UI and keeps patch validation behind command dispatch', () => {
    for (const suffix of ['rv-scene-settings-authoring-registrations.ts', 'rv-scene-settings-field-renderer.tsx',
      'rv-field-write-arguments.ts', 'scene-settings-patch-validation.ts', 'scene-settings-command-impl.ts',
      'model-settings/ModelSettingsGroup.tsx', 'model-settings/model-settings-entries.ts']) {
      expect(has(`/core/hmi/${suffix}`), `${suffix} leaked into startup`).toBe(false);
    }
    const section = eagerGraphPaths(resolve(ROOT, 'src/core/hmi/rv-component-section.tsx'), { metric: PIN_METRIC });
    expect(section.some(path => path.endsWith('/rv-scene-settings-authoring-registrations.ts'))).toBe(true);
    expect(section.some(path => path.endsWith('/scene-settings-patch-validation.ts'))).toBe(false);
    const command = eagerGraphPaths(resolve(ROOT, 'src/core/hmi/scene-settings-command-impl.ts'), { metric: PIN_METRIC });
    expect(command.some(path => path.endsWith('/scene-settings-patch-validation.ts'))).toBe(true);
  });

  it('four single-edge leaks stay closed: the start-up path reaches the leaf, not the table behind it (plan-2364)', () => {
    // Each of these was in the entry graph through ONE import of one small thing.
    // The GLB bake: three document writers call it inside an async function.
    expect(has('src/core/hmi/scene/rv-scene-glb-bake.ts')).toBe(false);
    // The planner's command table: the snap picker popup needs one button key.
    expect(has('src/core/hmi/snap-attach-key.ts')).toBe(true);
    expect(has('src/plugins/layout-planner/planner-commands.ts')).toBe(false);
    // The multiuser plugin: the shared-view banner needs one snapshot store.
    expect(has('src/core/hmi/shared-view-store.ts')).toBe(true);
    expect(has('src/plugins/multiuser-plugin.ts')).toBe(false);
    // The editor command table: the render-mode pill shows one command, declared with the view commands.
    expect(has('src/core/hmi/view-commands.ts')).toBe(true);
    expect(has('src/core/hmi/editor-command-descriptors.ts')).toBe(false);
    // The leaves must stay leaves, or the edge is back under another name.
    for (const leaf of ['src/core/hmi/snap-attach-key.ts', 'src/core/hmi/shared-view-store.ts']) {
      expect(eagerGraphPaths(resolve(ROOT, leaf), { metric: PIN_METRIC }), leaf).toHaveLength(1);
    }
  });

  it('keeps news queue arbitration eager and loads its presentation on demand', () => {
    expect(has('src/core/hmi/NewsDialogHost.tsx')).toBe(true);
    expect(has('src/core/hmi/NewsDialog.tsx')).toBe(false);
  });

  it('same-node sensor lookup has one eager implementation (plan-2396 N1)', () => {
    expect(has('/rv-mu-switcher.ts')).toBe(true);
    const lookups: string[] = [];
    const definitions: string[] = [];
    function scan(dir: string): void {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = resolve(dir, entry.name);
        if (entry.isDirectory()) scan(path);
        else if (/\.tsx?$/.test(entry.name)) {
          const source = readFileSync(path, 'utf8');
          for (const _ of source.matchAll(/getByPath<RVSensor>\(\s*['"]Sensor['"]/g)) lookups.push(norm(path));
          for (const _ of source.matchAll(/function\s+findSameNodeSensor\s*\(/g)) definitions.push(norm(path));
        }
      }
    }
    scan(resolve(ROOT, 'src/core/engine'));
    const helper = norm(resolve(ROOT, 'src/core/engine/rv-mu-switcher.ts'));
    expect(lookups).toEqual([helper]);
    expect(definitions).toEqual([helper]);
  });

  it('field groups and station sensor helpers stay outside startup (plan-2396)', () => {
    for (const suffix of ['rv-field-group.tsx', 'rv-field-groups.ts', 'rv-field-group-meta.ts', 'rv-ui-meta.ts', 'rv-odt.ui.json', 'rv-same-node-sensor.ts', 'rv-mu-data-field-renderers.tsx']) {
      expect(has('/' + suffix), `startup eagerly imports ${suffix}`).toBe(false);
    }
    const body = eagerGraphPaths(resolve(ROOT, 'src/features/mu-data.body.ts'), { metric: PIN_METRIC });
    for (const suffix of ['rv-same-node-sensor.ts', 'rv-mu-data-field-renderers.tsx']) {
      expect(body.some(path => path.endsWith('/' + suffix)), suffix).toBe(true);
    }
  });

  it('MU data hooks stay eager while the store and feature body require activation (plan-2328)', () => {
    expect(has('src/core/engine/rv-mu-lifecycle-hooks.ts')).toBe(true);
    expect(has('src/core/engine/rv-mu-data.ts')).toBe(false);
    expect(has('src/core/engine/rv-mu-data-writer.ts')).toBe(false);
    expect(has('src/core/engine/rv-barcode-reader.ts')).toBe(false);
    expect(has('src/features/mu-data.body.ts')).toBe(false);
    expect(has('src/core/engine/rv-mu-data-label-pool.ts')).toBe(false);
    expect(has('src/core/hmi/MUDataInspectorSection.tsx')).toBe(false);
    const body = eagerGraphPaths(resolve(ROOT, 'src/features/mu-data.body.ts'), { metric: PIN_METRIC });
    expect(body.some(f => f.endsWith('src/core/engine/rv-mu-data.ts'))).toBe(true);
    expect(body.some(f => f.endsWith('src/core/engine/rv-mu-data-writer.ts'))).toBe(true);
    expect(body.some(f => f.endsWith('src/core/engine/rv-barcode-reader.ts'))).toBe(true);
    expect(body.some(f => f.endsWith('src/core/engine/rv-mu-data-label-pool.ts'))).toBe(true);
    expect(body.some(f => f.endsWith('src/core/hmi/MUDataInspectorSection.tsx'))).toBe(true);
    // Selecting a node must not bridge the lazy boundary through an extension.
    for (const entry of ['src/core/hmi/rv-property-inspector.tsx', 'src/core/hmi/settings/VisualTab.tsx']) {
      const ui = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      for (const suffix of ['rv-mu-data.ts', 'rv-mu-data-label-pool.ts', 'MUDataInspectorSection.tsx', 'mu-data.body.ts']) {
        expect(ui.some(f => f.endsWith('/' + suffix)), `${entry} eagerly imports ${suffix}`).toBe(false);
      }
    }
    const editor = eagerGraphPaths(resolve(ROOT, 'src/core/hmi/rv-struct-list-field-renderer.tsx'), { metric: PIN_METRIC });
    expect(editor.some(f => f.endsWith('src/core/engine/rv-mu-data-types.ts'))).toBe(true);
    expect(editor.some(f => f.endsWith('src/core/engine/rv-mu-data.ts'))).toBe(false);
    expect(editor.some(f => f.endsWith('src/features/mu-data.body.ts'))).toBe(false);
    // The shared rules must remain a leaf: no registration, component or store edges.
    expect(eagerGraphPaths(resolve(ROOT, 'src/core/engine/rv-mu-data-types.ts'), { metric: PIN_METRIC })).toHaveLength(1);
  });

  it('mqtt, twincat and ctrlx adapters are on-demand features (plan-2431)', () => {
    for (const protocol of ['mqtt', 'twincat-hmi', 'ctrlx']) {
      expect(has(`src/interfaces/${protocol}-interface.ts`), `${protocol} leaked into startup`).toBe(false);
      expect(has(`src/features/interface-${protocol}.body.ts`)).toBe(false);
    }
    expect(has('src/features/interfaces.register.ts')).toBe(true);
    // Type-only manager/viewer imports and dynamic body imports leave only the declaration itself.
    expect(eagerGraphPaths(resolve(ROOT, 'src/features/interfaces.register.ts'), { metric: PIN_METRIC }))
      .toEqual([norm(resolve(ROOT, 'src/features/interfaces.register.ts'))]);
  });

  it('boot registers WebSocket Realtime eagerly without importing the on-demand adapters', () => {
    // This text guard governs the interface registration block, pinned by both positive
    // assertions below (inventory `governs`); the graph guards above cover startup reachability.
    const boot = readFileSync(resolve(ROOT, 'src/boot/boot-viewer.ts'), 'utf8');
    expect(boot).toContain("import { WebSocketRealtimeInterface } from '../interfaces/websocket-realtime-interface'");
    expect(boot).toContain('ifaceManager.register(new WebSocketRealtimeInterface())');
    for (const protocol of ['mqtt', 'twincat-hmi', 'ctrlx']) {
      expect(boot).not.toContain(`../interfaces/${protocol}-interface`);
    }
  });

  it('text signal presentation and command bodies load on demand, with descriptors eager (plan-2370)', () => {
    expect(has('src/plugins/sim-controller/sim-commands.ts')).toBe(true);
    // P2's worker parser already lives behind the worker activation boundary.
    expect(has('src/interfaces/signal-transport-core.ts')).toBe(false);
    for (const suffix of [
      'src/core/hmi/ForceTextPopover.tsx',
      'src/core/hmi/SignalTextDisplay.tsx',
      'src/core/hmi/SignalEditDialog.tsx',
      'src/plugins/sim-controller/signal-set-text-impl.ts',
    ]) expect(has(suffix), `${suffix} leaked into startup`).toBe(false);
    // Inspector and list entry points must not reopen the text presentation boundary.
    for (const entry of ['rv-signal-badge.tsx', 'SignalListItem.tsx', 'rv-component-section.tsx']) {
      const ui = eagerGraphPaths(resolve(ROOT, 'src/core/hmi', entry), { metric: PIN_METRIC });
      for (const suffix of ['ForceTextPopover.tsx', 'SignalTextDisplay.tsx', 'SignalEditDialog.tsx']) {
        expect(ui.some(f => f.endsWith('/' + suffix)), `${entry} eagerly imports ${suffix}`).toBe(false);
      }
    }
  });

  it('the registry core is in the entry graph; the descriptors ride with the (lazy) bridge', () => {
    expect(has('src/core/hmi/rv-command-registry.ts')).toBe(true);
    const bridge = [...eagerGraph(resolve(ROOT, 'src/plugins/mcp-bridge-plugin.ts'), { metric: PIN_METRIC })].map(norm);
    expect(bridge.some((f) => f.endsWith('src/core/hmi/editor-command-descriptors.ts'))).toBe(true);
    expect(bridge.some((f) => f.includes('realvirtual-WebViewer-Private~') && f.endsWith('/asset-editor/editor-commands.ts')))
      .toBe(false);
  });

  it('parameter editing implementations stay behind the inspector and command load boundaries', () => {
    for (const suffix of [
      'src/core/hmi/rv-parametric-values-editor.tsx',
      'src/core/hmi/ParametricWindow.tsx',
      'src/core/hmi/ParametricWindowsHost.tsx',
      'src/core/hmi/parametric-window-store.ts',
      'src/core/hmi/rv-parametric-params-editor.tsx',
      'src/core/hmi/rv-parametric-code-view.tsx',
      'src/core/hmi/rv-validated-number-editor.tsx',
      'src/core/editor/rv-parametric-command.ts',
      'src/features/parametric-quick-edit.body.ts',
      'src/core/hmi/HoverMenuLayer.tsx',
      'src/core/hmi/hover-menu-registry.ts',
      'src/core/hmi/register-hover-menu.tsx',
      'src/core/hmi/tooltip/parametric-tooltip-target.ts',
      'src/core/hmi/tooltip/tooltip-types.ts',
    ]) expect(has(suffix), `${suffix} leaked into startup`).toBe(false);
    expect(has('src/core/hmi/rv-parametric-values-field.tsx')).toBe(true);
  });

  it('connection creation keeps its command implementation and form lazy', () => {
    expect(has('src/core/hmi/rv-connections-section.tsx')).toBe(false);
    expect(has('src/core/hmi/connection-command-impl.ts')).toBe(false);
    expect(has('src/core/hmi/ConnectionAddDialog.tsx')).toBe(false);
  });

  it('the DES-only bodies of the behaviours (Source modes, conveyor lane) load with the DES runner, not at startup', () => {
    // The behaviours are start-up code through the eager glob in core/behaviors.ts, which the static walk
    // from main.ts does not see: every behaviour file is a root of its own here.
    const dir = resolve(ROOT, 'src/behaviors');
    const behaviours = readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => [f, eagerGraphPaths(resolve(dir, f), { metric: PIN_METRIC })] as const);
    const runner = eagerGraphPaths(resolve(ROOT, 'src/plugins/des/des-runner.ts'), { metric: PIN_METRIC });
    for (const suffix of ['src/behaviors/_shared/source-des-modes.ts', 'src/behaviors/_shared/conveyor-lane.ts', 'src/behaviors/_shared/des-bodies.ts']) {
      expect(has(suffix), suffix + ' leaked into startup').toBe(false);
      for (const [file, paths] of behaviours) {
        expect(paths.some((f) => f.endsWith(suffix)), 'behaviors/' + file + ' imports ' + suffix).toBe(false);
      }
      expect(runner.some((f) => f.endsWith(suffix)), 'the DES runner must load ' + suffix).toBe(true);
    }
  });

  it('the background simulation clock host stays lazy; the loop knows only its type (plan-2330)', () => {
    expect(has('src/core/engine/rv-simulation-loop.ts')).toBe(true);
    expect(has('src/core/engine/rv-sim-clock.ts'), 'rv-sim-clock.ts leaked into startup').toBe(false);
    expect(has('src/interfaces/connect-clock-tick.ts'), 'gateway clock channel leaked into startup').toBe(false);
    expect(has('src/core/engine/rv-sim-clock-worker.ts'), 'the clock worker leaked into startup').toBe(false);
    // plan-2360: realtime (clock as primary pace maker) is opt-in; the loop only type-imports it.
    expect(has('src/core/engine/rv-sim-clock-primary.ts'), 'rv-sim-clock-primary.ts leaked into startup').toBe(false);
    expect(has('src/core/engine/rv-sim-realtime.ts'), 'Realtime policy leaked into startup').toBe(false);
  });

  it('the TransportStopper push step and the runtime-clone replica builder stay lazy (plan-2325)', () => {
    expect(has('src/core/engine/rv-transport-stopper.ts')).toBe(true);
    expect(has('src/core/engine/rv-stopper-push.ts'), 'rv-stopper-push.ts leaked into startup').toBe(false);
    expect(has('src/core/engine/rv-runtime-clone-replicas-build.ts'), 'replica builder leaked into startup').toBe(false);
  });

  it('the CONNECT approval query and the write-refusal wiring stay lazy (plan-2400)', () => {
    // The stores and the guard in the command descriptors are eager; the fetch, the signal-store
    // observer and the refused-command listener load only when a decision or a read-only tab needs them.
    expect(has('src/core/hmi/ai-consent-store.ts')).toBe(true);
    expect(has('src/core/hmi/connect-write-seat-refusal.ts')).toBe(true);
    expect(has('src/core/hmi/connect-agent-approval-fetch.ts'), 'the /agent-approval query leaked into startup').toBe(false);
    expect(has('src/core/hmi/connect-write-refusal-wiring.ts'), 'the write-refusal wiring leaked into startup').toBe(false);
  });

  it('keeps the AI answer dialog and its link and part lookups behind first use (LOP #949)', () => {
    for (const file of [
      'src/core/hmi/SearchAiDialog.tsx', 'src/core/hmi/linkify-answer.ts',
      'src/core/hmi/PartLink.tsx', 'src/core/engine/rv-doc-node-map.ts',
    ]) {
      expect(has(file), `${file} leaked into startup`).toBe(false);
    }
  });

  it('the AI setup checklist stays out of the startup graph (plan-2499)', () => {
    for (const file of ['src/core/hmi/ai-setup-model.ts', 'src/core/hmi/ai-setup-client.ts', 'src/core/hmi/AiSetupChecklist.tsx',
      'src/core/hmi/ai-setup-controller.ts', 'src/core/hmi/ai-project-mcp-json.ts', 'src/core/hmi/AiProjectMcpAction.tsx']) {
      expect(has(file), `${file} leaked into startup`).toBe(false);
    }
    expect(graph.filter((f) => f.endsWith('/plugins/ai-prompt/AiSetupCard.tsx')), 'AiSetupCard leaked into startup')
      .toEqual([]);
  });

  it('the private command implementations are NOT (they stay behind import())', () => {
    expect(graph.filter((f) => f.includes('realvirtual-WebViewer-Private~') && f.endsWith('/asset-editor/editor-commands.ts')))
      .toEqual([]);
  });
});

/**
 * plan-779 — the EAGER-SOURCE RATCHET.
 *
 * ## Why this exists
 *
 * This file used to walk the whole eager graph and then assert four things about
 * ONE feature: that it has more than 100 files, and that two named modules are /
 * are not in it. It computed the number that would have caught every startup-path
 * regression of the last three months and threw it away.
 *
 * On 25.10.2026 the dist entry was 314_528 B over its budget with NO single leak:
 * four deliberately eager features, a grown schema and diffuse growth. Measured at
 * the commits that introduced them, each of the four moved the sum below by
 * +221_407, +363_333, +93_287 and +153_530 B — all of them visible WITHOUT a build,
 * in seconds, at the moment they landed, by a number this file was already computing
 * and discarding. (How well a single absolute threshold can tell such a cluster from
 * an ordinary day on this trunk is a separate question, answered honestly under
 * *Tolerance* below: not very.)
 *
 * ## What it measures, and what it does NOT
 *
 * Since plan-2531 Phase 1 this measures LF-normalised UTF-8 CODE without comments,
 * with a fixed reserve of 150_000 B above the measurement. There were 131 re-pins
 * in a month; comments are not startup cost and must not consume this reserve.
 * The per-change delta guard of plan-2415 is deliberately NOT built (plan-2531).
 * The source-byte measurements and tolerance discussion below remain as history;
 * this comment-free metric and fixed reserve supersede that earlier policy.
 *
 * The bytes of SOURCE statically reachable from `src/main.ts` — the same walk the
 * suite above uses, so `eager` means one thing in this file. It is deliberately not
 * a bundle measurement: no minification, no tree-shaking, no npm packages (a bare
 * specifier is not an edge). It therefore does not predict the entry chunk's size
 * and must never be confused with the `entry-chunk` pin. What it DOES track is the
 * only thing a lazy-loading rule is about: how much code the startup path can reach
 * without crossing an `import()`.
 * Since plan-2656 P3 the pin uses full: .mjs modules and eager-glob files, including
 * transitive imports, count alongside .ts/.tsx; dynamic imports and lazy globs stay out.
 *
 * ## WHEN THIS TEST GOES RED
 *
 * It is red because the startup path grew. There are exactly two honest answers,
 * and raising the number quietly is neither:
 *
 *  1. **Make the new code lazy.** Put it behind `import()` (a feature stub, a
 *     `lazy(() => import(...))` panel, a plugin body) so the boot path no longer
 *     reaches it. The failure message names the ten biggest files in the graph and
 *     the delta, which is usually enough to see what arrived.
 *  2. **Turn the ratchet on purpose.** If the growth is wanted in the boot path,
 *     re-pin `eager-source-graph` in `tests/bundle-budgets.json` — WITH the commit
 *     it was measured at, a note saying what grew, and `onMergeTarget: true`.
 *     `bundle-budget-provenance.node.test.ts` checks that record; a pin taken on a
 *     feature branch is refused there, for the reason that file's $note explains.
 *
 * ## Tolerance — and what it can and cannot do
 *
 * 150_153 B above the 25.10.2026 measurement (0.95 %), the number and its reasoning
 * in `tests/bundle-budgets.json`. It is ONE median day of trunk growth, not a noise
 * band, and the difference matters:
 *
 * The eager graph was measured at every first-parent commit of main between
 * 2026-10-13 and 2026-10-25 (14_068_445 -> 15_874_627 B). The twelve daily deltas are
 * 226 / 1_972 / 41_010 / 53_891 / 56_002 / 99_517 / 144_547 / 197_847 / 210_009 /
 * 214_180 / 312_794 / 474_187 B — median ~122 kB. The smallest of the four clusters
 * this guard exists for is +93_287 B. So ordinary trunk movement and a cluster are
 * the SAME SIZE on this metric, and no absolute threshold separates them: loose
 * enough for a quiet week means blind to a cluster.
 *
 * The consequence is deliberate and should not be filed as a bug: this ratchet trips
 * every few days of normal work. When it does, the startup path really has grown by
 * more than a day's worth, which is the cheapest possible moment to ask lazy-or-eager.
 * The variant that WOULD separate the two is a per-change guard — the eager sum of
 * the worktree against the eager sum of the merge-base tree, which needs no build
 * either. That is the recommended successor, not a bigger number here.
 */
describe('bundle: eager-source ratchet (plan-779)', () => {
  const PIN = BUDGETS.pins['eager-source-graph'];

  it('signal rename batch, trigger, history and scope-field wiring stay outside startup', () => {
    const paths = eagerGraphPaths(resolve(ROOT, 'src/main.ts'), { metric: PIN_METRIC });
    for (const file of ['engine/rv-signal-rename-batch.ts', 'engine/rv-signal-rename-batch-execution.ts',
      'engine/rv-signal-rename-batch-connect.ts', 'engine/rv-signal-rename-trigger.ts',
      'engine/rv-signal-rename-history.ts', 'features/signal-rename-plan.body.ts',
      'features/signal-scope-edit.body.ts', 'hmi/signal-scope-field-wiring.ts',
      'engine/rv-signal-rename-coordinator.ts', 'engine/rv-instance-scope-edit.ts',
      'hmi/signal-scope-reset.body.ts']) {
      expect(paths.some(path => path.endsWith(`/${file}`)), file).toBe(false);
    }
  });

  it('keeps point-kind services and point editing content behind the robot feature', () => {
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const files = eagerGraphPaths(resolve(ROOT, entry), { metric: PIN_METRIC });
      for (const file of ['src/core/engine/rv-robot-point-kinds.ts', 'src/core/hmi/robot-point-kind-commands.ts', 'src/core/hmi/IKTargetQuickEdit.tsx']) {
        expect(files.includes(norm(resolve(ROOT, file))), `${entry}: ${file}`).toBe(false);
      }
    }
  });

  it('keeps placement mapping replay eager and the user-action writer lazy', () => {
    const paths = eagerGraphPaths(resolve(ROOT, 'src/main.ts'), { metric: PIN_METRIC });
    expect(paths.some(f => f.endsWith('/signal-bind/placement-mapping-projection.ts'))).toBe(true);
    expect(paths.some(f => f.endsWith('/signal-bind/placement-mapping-ops.ts'))).toBe(false);
    expect(paths.some(f => f.endsWith('/engine/rv-signal-rename-routing.ts'))).toBe(false);
    expect(paths.some(f => f.endsWith('/signal-bind/SignalBindingRefusal.tsx'))).toBe(false);
  });

  it('the eager source graph stays inside its ratchet', () => {
    const files = [...eagerGraph(resolve(ROOT, 'src/main.ts'), { metric: PIN_METRIC })].sort();
    // plan-2713: gated placement diagnostics load at their use site.
    expect(files.includes(resolve(ROOT, 'src/core/engine/rv-signal-placement-problems.body.ts'))).toBe(false);
    expect(files.includes(resolve(ROOT, 'src/core/hmi/scene/rv-scene-draft-origin.ts'))).toBe(false);
    expect(files.length, 'the walk returned no graph — resolution broken, not a size result')
      .toBeGreaterThan(100);

    // LF-normalised bytes (CRLF counts as one byte), so the number is the same in a CRLF
    // worktree (core.autocrlf=true) as in the canonical LF tree. Raw on-disk sizes made this
    // test falsely red in worktrees (+2_234 B, measured 2026-11-04).
    //
    // Two independent measurements of the same quantity: the byte count of the file with
    // CRLF dropped, and the size the decoded text occupies when LF-normalised and re-encoded.
    // The oracle must not compute the way the subject does — a mistake in one path
    // (counting UTF-16 code units, say, which is the bug the dist-entry budget had
    // until 2026-08-08) shows up as a disagreement instead of as a wrong budget.
    // Plan-2531 keeps the two-path oracle for code bytes: comment ranges in codeBytes
    // versus independent scanner trivia removal, with JSX-aware parsing on both paths.
    const sizes = new Map<string, number>();
    let measured = 0;
    let reEncoded = 0;
    for (const f of files) {
      const bytes = codeBytes(f);
      sizes.set(f, bytes);
      const scanned = scannerCodeBytes(f);
      expect(scanned, `${norm(f)}: comment-range and scanner code-byte measurements disagree`).toBe(bytes);
      measured += bytes;
      reEncoded += scanned;
    }
    expect(
      reEncoded,
      'comment-range and scanner code-byte measurements disagree — fix the measurement; this is not a size regression',
    ).toBe(measured);

    console.info(`eager source graph: ${measured} code B without comments in ${files.length} files (pinned ${PIN.measuredBytes} B, reserve ${PIN.reserveBytes} B)`);
    if (isOverBudget(measured, PIN)) {
      const biggest = files
        .map((f) => ({ f: norm(f).replace(/^.*?\/(realvirtual-WebViewer[^/]*\/)/, '$1'), b: sizes.get(f)! }))
        .sort((a, b) => b.b - a.b)
        .slice(0, 10)
        .map((x) => `  ${String(x.b).padStart(7)}  ${x.f}`)
        .join('\n');
      throw new Error(
        `eager source graph: ${measured} code B without comments in ${files.length} files, budget ${PIN.budgetBytes} B `
        + `(+${measured - PIN.budgetBytes} B over; pinned ${PIN.measuredBytes} B at ${PIN.measuredAt.commit}).\n`
        + `The fixed ${PIN.reserveBytes} B reserve is exhausted; comments do not count.\n`
        + 'The startup path grew. Either make the new code lazy (put it behind import()), or turn the\n'
        + 'ratchet on purpose: re-pin `eager-source-graph` in tests/bundle-budgets.json, measured on the\n'
        + 'merge target (no build needed — this walk IS the measurement), with a note saying what grew\n'
        + `and onMergeTarget: true. Ten biggest files in the eager graph:\n${biggest}`,
      );
    }
    expect(measured).toBeLessThan(PIN.budgetBytes);
  }, 60_000); // Two independent comment scans per eager file need more than the default 5 s on a busy host.
});
