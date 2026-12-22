// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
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
import { ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import { ensureCameraCommandsRegistered } from '../src/core/hmi/camera-commands';
import { ensureSelectionCommandsRegistered } from '../src/core/hmi/selection-commands';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { ensureDesRunCommandsRegistered } from '../src/core/hmi/des-run-commands';

it('exposes no mail command id or WEB MCP tool name (public sources only)', async () => {
  // Follow the parity gate's bootstrap; the CONNECT allowlist is checked in the private repository.
  const registry = new CommandRegistry();
  for (const register of [ensureEditorCommandsRegistered, ensurePlannerCommandsRegistered,
    ensureSimCommandsRegistered, ensureViewCommandsRegistered, ensureSessionOverlayCommandsRegistered,
    ensureComponentCommandsRegistered, ensureQueryCommandsRegistered, ensureDocumentCommandsRegistered,
    ensureSignalAutomapCommandsRegistered, ensureDesPlcCommandsRegistered, ensureMechanismCommandsRegistered,
    ensureMuCommandsRegistered, ensureSolidCraftCommandsRegistered, ensureKnowledgeCommandsRegistered,
    ensureDocumentInfoCommandsRegistered, ensureSignalBindCommandsRegistered, ensureSeparateCommandRegistered,
    ensureGenerateUVsCommandRegistered, ensureLibraryCommandsRegistered, ensureIkCommandsRegistered,
    ensureConnectCommandsRegistered, ensureCameraCommandsRegistered, ensureSelectionCommandsRegistered,
    ensureUiPanelCommandsRegistered, ensureDesRunCommandsRegistered]) register(registry);
  const { McpBridgePlugin } = await import('../src/plugins/mcp-bridge-plugin');
  const toolNames = new McpBridgePlugin().mcpToolInstances.flatMap(instance => listToolEntries(instance).map(tool => tool.name));
  const commandIds = registry.list().map(command => command.id);
  expect(commandIds.length).toBeGreaterThan(0); expect(toolNames.length).toBeGreaterThan(0);
  for (const id of [...commandIds, ...toolNames]) expect(id, id).not.toMatch(/mail/i);
}, 240_000);
