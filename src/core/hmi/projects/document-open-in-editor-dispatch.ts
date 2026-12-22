// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, type CommandRegistry, type ExecuteResult } from '../rv-command-registry';
import { ensureOpenInEditorCommandRegistered, OPEN_IN_EDITOR_COMMAND } from './document-open-in-editor-command';

type RegistryViewer = Parameters<CommandRegistry['enabled']>[2];

/** The menu item clicked: dispatch by id, in the click's tick. */
export function dispatchOpenInEditor(
  documentId: string, viewer: RegistryViewer, registry: CommandRegistry = commandRegistry,
): Promise<ExecuteResult> {
  ensureOpenInEditorCommandRegistered(registry);
  return registry.execute(OPEN_IN_EDITOR_COMMAND, { documentId }, { origin: 'ui', viewer });
}
