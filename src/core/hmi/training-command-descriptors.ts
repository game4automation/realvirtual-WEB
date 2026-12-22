// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { commandRegistry, type CommandDescriptor, type CommandImpl, type CommandRegistry } from './rv-command-registry';

export interface TrainingCommandsModule { readonly impls: Readonly<Record<string, CommandImpl<never, unknown> | undefined>> }
export const TRAINING_COMMAND_IDS = ['scenario.list', 'scenario.activate', 'ioModule.generateFromSignals',
  'trainingLock.setTeacherPassword', 'trainingLock.createTeacherLink', 'trainingLock.unlock'] as const;
const load = (): Promise<TrainingCommandsModule> => import('@rv-private/training/training-commands');
export function createTrainingCommandDescriptors(options: { available: boolean; load: () => Promise<TrainingCommandsModule> }): CommandDescriptor<never, unknown>[] {
  return TRAINING_COMMAND_IDS.map((id): CommandDescriptor<never, unknown> => ({
    id, label: id, readOnly: id === 'scenario.list' || id === 'trainingLock.unlock',
    scope: id === 'ioModule.generateFromSignals' || id === 'trainingLock.setTeacherPassword' || id === 'trainingLock.createTeacherLink' ? 'editor' : 'none', available: options.available,
    unavailableReason: 'unavailable', argsSchema: id === 'scenario.activate' ? { name: 'string' }
      : id === 'ioModule.generateFromSignals' ? { channelsPerModule: 'number' }
      : id === 'trainingLock.setTeacherPassword' || id === 'trainingLock.unlock' ? { password: 'string' } : {},
    ...(id === 'scenario.activate' ? { toolClass: 'sim' as const } : {}),
    ...(id === 'ioModule.generateFromSignals' ? { toolClass: 'edit' as const, macro: true, undoLabel: 'Generate IO modules' } : {}),
    ...(id === 'trainingLock.setTeacherPassword' ? { toolClass: 'edit' as const, sensitiveArgs: ['password'], undoLabel: 'Set teacher password' } : {}),
    ...(id === 'trainingLock.createTeacherLink' ? { toolClass: 'edit' as const, sensitiveResult: true, undoLabel: 'Create teacher link' } : {}),
    ...(id === 'trainingLock.unlock' ? { toolClass: 'read' as const, sensitiveArgs: ['password'] } : {}),
    impl: () => options.load().then(module => module.impls[id] ?? null),
  }));
}
const registered = new WeakSet<CommandRegistry>();
export function ensureTrainingCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const descriptor of createTrainingCommandDescriptors({ available: __RV_HAS_PRIVATE__, load })) registry.register(descriptor);
}
