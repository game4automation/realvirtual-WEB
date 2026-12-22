// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { listToolEntries } from '../src/core/engine/rv-mcp-tools';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { ensurePlannerCommandsRegistered } from '../src/plugins/layout-planner/planner-commands';
import { ensureSimCommandsRegistered } from '../src/plugins/sim-controller/sim-commands';
import { ensureViewCommandsRegistered } from '../src/core/hmi/view-commands';
import { ensureSessionOverlayCommandsRegistered } from '../src/core/hmi/session-overlay-commands';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { ensureQueryCommandsRegistered } from '../src/core/hmi/query-commands';
import { ensureDocumentCommandsRegistered } from '../src/core/hmi/document-commands';
import { ensureSignalAutomapCommandsRegistered } from '../src/core/hmi/signal-automap-commands';
import { ensureDesPlcCommandsRegistered } from '../src/core/hmi/des-plc-commands';
import { ensureMechanismCommandsRegistered } from '../src/core/hmi/mechanism-command-descriptors';
import { ensureMuCommandsRegistered } from '../src/plugins/mu-interaction-plugin';
import { ensureSolidCraftCommandsRegistered } from '../src/core/hmi/solidcraft-command-descriptors';
import { ensureKnowledgeCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-knowledge-tools';
import { ensureDocumentInfoCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-document-info-tools';
import { ensureSignalBindCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-signal-bind-tools';
import { ensureGenerateUVsCommandRegistered, ensureSeparateCommandRegistered } from '../src/plugins/mcp-bridge/rv-mcp-editor-tools';
import { ensureLibraryCommandsRegistered } from '../src/core/library/library-commands';
import { ensureIkCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { ensureCameraCommandsRegistered } from '../src/core/hmi/camera-commands';
import { ensureSelectionCommandsRegistered } from '../src/core/hmi/selection-commands';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { ensureShareCommandsRegistered } from '../src/core/share/share-commands';
import { ensureDesRunCommandsRegistered } from '../src/core/hmi/des-run-commands';

it('keeps the upload entry point exclusive to the Share dialog (9.18 f)', () => {
  const root = resolve('src');
  // plan-2327: the dialog runs the encrypted pipeline (rv-share-encrypted-flow.ts), which
  // is the only caller of the upload; the pipeline itself is run only by the dialog.
  const uploadAllowed = new Set(['core/share/ShareDialog.tsx', 'core/share/rv-share-upload.ts',
    'core/share/rv-share-encrypted-flow.ts']);
  const pipelineAllowed = new Set(['core/share/ShareDialog.tsx', 'core/share/rv-share-encrypted-flow.ts']);
  const violations: string[] = [];
  function scan(dir: string, prefix = ''): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      const path = resolve(dir, entry.name);
      if (entry.isDirectory()) { scan(path, relative + '/'); continue; }
      const source = readFileSync(path, 'utf8');
      if (!uploadAllowed.has(relative) && /\b(?:uploadSharedGlb|uploadShare)\b/.test(source)) violations.push(relative);
      if (!pipelineAllowed.has(relative) && /\brunEncryptedShare\b/.test(source)) violations.push(`${relative} (runEncryptedShare)`);
    }
  }
  scan(root);
  expect(violations).toEqual([]);
});

it('exposes no share upload/create command or MCP tool (9.18 f)', async () => {
  // Reuse the bootstrap and enumeration from rv-command-mcp-parity.node.test.ts.
  const registry = new CommandRegistry();
  for (const register of [ensureEditorCommandsRegistered, ensurePlannerCommandsRegistered,
    ensureSimCommandsRegistered, ensureViewCommandsRegistered, ensureSessionOverlayCommandsRegistered,
    ensureComponentCommandsRegistered, ensureQueryCommandsRegistered, ensureDocumentCommandsRegistered,
    ensureSignalAutomapCommandsRegistered, ensureDesPlcCommandsRegistered, ensureMechanismCommandsRegistered,
    ensureMuCommandsRegistered, ensureSolidCraftCommandsRegistered, ensureKnowledgeCommandsRegistered,
    ensureDocumentInfoCommandsRegistered, ensureSignalBindCommandsRegistered, ensureSeparateCommandRegistered,
    ensureGenerateUVsCommandRegistered, ensureLibraryCommandsRegistered, ensureIkCommandsRegistered,
    ensureCameraCommandsRegistered, ensureSelectionCommandsRegistered, ensureUiPanelCommandsRegistered,
    ensureDesRunCommandsRegistered, ensureShareCommandsRegistered]) register(registry);
  const { McpBridgePlugin } = await import('../src/plugins/mcp-bridge-plugin');
  const toolNames = new McpBridgePlugin().mcpToolInstances.flatMap(instance => listToolEntries(instance).map(tool => tool.name));
  const commandIds = registry.list().map(command => command.id);
  expect(commandIds.length).toBeGreaterThan(0); expect(toolNames.length).toBeGreaterThan(0);
  for (const name of [...commandIds, ...toolNames]) {
    expect(/share/i.test(name) && /upload|create/i.test(name), name).toBe(false);
  }
}, 240_000);
