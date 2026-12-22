// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-command-id-hints — where an id that is NOT a command leads.
 *
 * An `unknown` answer lists ids that are spelled alike (`findSimilarCommands`). That helps
 * with a typo and misleads when an agent guessed a capability that exists under another door:
 * `editor.componentTypes` is spelled like `des.components`, and what the agent wanted is a tool.
 * This table is the data for that second case — one line per id an agent really tried, with the
 * way that works. It is never a command registration and never changes what runs.
 *
 * Keys are lowercase; every tool and command a hint names must exist (the test of this file's
 * consumer checks the entry it relies on).
 */
export const COMMAND_ID_HINTS: Readonly<Record<string, string>> = {
  'editor.componenttypes':
    'Component types are not a command: the tool web_component_schema (no argument) lists the types '
    + 'you can add, web_component_schema(type) lists the fields of one. Attach one with '
    + 'web_execute("editor.addComponent", {"path": "<node>", "type": "<type>"}).',
};

/** The hint for an id that is not a registered command, or undefined. */
export function hintForUnknownCommand(id: string): string | undefined {
  return COMMAND_ID_HINTS[id.trim().toLowerCase()];
}
