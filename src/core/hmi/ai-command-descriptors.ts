// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Public AI descriptors, loaded lazily; the private plugin attaches implementations. */
import { commandRegistry, type CommandDescriptor, type CommandImpl, type CommandRegistry } from './rv-command-registry';

export const AI_PROMPT = 'ai.prompt';
export const AI_CANCEL = 'ai.cancel';
export const AI_COMMAND_IDS = [AI_PROMPT, AI_CANCEL] as const;
export const AI_UNAVAILABLE_REASON = 'The AI window is not available in this build';

type Impls = Partial<Record<string, CommandImpl<never, unknown>>>;
const holders = new WeakMap<CommandRegistry, Impls>();
const registered = new WeakSet<CommandRegistry>();
const LABELS = { [AI_PROMPT]: 'Run AI prompt', [AI_CANCEL]: 'Cancel AI prompt' };
const ARGS: Record<string, CommandDescriptor['argsSchema']> = {
  [AI_PROMPT]: { prompt: 'string', backend: 'string' },
  [AI_CANCEL]: {},
};

/** Idempotent per registry. Descriptors remain registered after detach. */
export function ensureAiCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const id of AI_COMMAND_IDS) {
    registry.register<never, unknown>({
      id, label: LABELS[id], readOnly: false, scope: 'none', available: true,
      unavailableReason: AI_UNAVAILABLE_REASON,
      argsSchema: ARGS[id]!,
      ...(id === AI_PROMPT ? { toolClass: 'destructive' as const, gatewayCapability: 'aiCommandClasses' } : {}),
      availableNow: () => holders.get(registry)?.[id] != null,
      impl: () => Promise.resolve(holders.get(registry)?.[id] ?? null),
    });
  }
}

/** Seed attached implementations so enabled() and clicks take effect synchronously. */
export function setAiCommandImpls(registry: CommandRegistry, impls: Impls | null): void {
  if (impls) holders.set(registry, impls);
  else holders.delete(registry);
  for (const id of AI_COMMAND_IDS) registry.invalidateImpl(id, impls?.[id]);
}

/** Only the current attachment may clear the holder. */
export function aiCommandImplsAre(registry: CommandRegistry, impls: Impls): boolean {
  return holders.get(registry) === impls;
}
