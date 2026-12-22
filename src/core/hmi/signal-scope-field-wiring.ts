// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { isReleased } from '../rv-release-gate';
import { SIGNAL_TYPES } from '../engine/rv-signal-construction';
import { registerFieldWriteCommand } from '../engine/rv-component-registry';
import { registerInspectorFieldWriter } from './rv-inspector-field-writer-registry';
import { commandRegistry, type CommandImpl } from './rv-command-registry';
import { signalRenameCoordinatorFor, signalRenameEnvironmentFor } from './signal-rename-wiring';
import type { SignalScopeFieldArgs } from '../engine/rv-signal-rename-entry';

const COMMAND = 'signal.scopeField.set';
const gate = () => isReleased('signals.placementLocal');
type ScopeFieldCommandArgs = Omit<SignalScopeFieldArgs, 'value'> & { change: { value: unknown; reset?: boolean } };
let owners = 0;
let release: (() => void) | undefined;

/** Shared registry entries live until the last viewer releases its wiring. */
export function installSignalScopeFieldWriters(): () => void {
  if (owners++ === 0) {
    const impl: CommandImpl<ScopeFieldCommandArgs, void> = {
      enabled: (_ctx, args) => !gate() ? { reason: 'Placement-local signal rename is not released.' }
        : !args || !args.change || !Object.prototype.hasOwnProperty.call(args.change, 'value')
          ? { reason: 'A scope field value is required.', kind: 'invalid-args' } : true,
      resolveArgs: (_ctx, args) => ({ ...args }),
      run: async (ctx, args) => {
        const env = signalRenameEnvironmentFor(ctx.viewer), coordinator = signalRenameCoordinatorFor(ctx.viewer);
        const node = ctx.viewer.registry?.getNode(args.nodePath), head = JSON.stringify(env.docs.model?.document.historyHead());
        const { applySignalScopeField } = await import('../engine/rv-signal-rename-entry');
        if (ctx.isCurrent?.() === false || signalRenameEnvironmentFor(ctx.viewer).docs.model?.document !== env.docs.model?.document
          || ctx.viewer.registry?.getNode(args.nodePath) !== node || JSON.stringify(env.docs.model?.document.historyHead()) !== head) {
          throw new Error('The editing document changed before the scope edit.');
        }
        await applySignalScopeField(ctx.viewer, coordinator, env, { ...args, value: args.change.value, reset: args.change.reset });
      },
    };
    const off = [commandRegistry.register<ScopeFieldCommandArgs, void>({ id: COMMAND, label: 'Change signal scope',
      readOnly: false, macro: true, scope: 'none', available: true, unavailableReason: 'Signal scope editing is unavailable.',
      argsSchema: { nodePath: 'string', componentType: 'string', field: 'string', change: 'object' },
      impl: async () => impl, eagerImpl: impl })];
    for (const [type, field] of [...SIGNAL_TYPES.map(type => [type, 'Global']), ['InstanceScope', 'PrefixNode']]) {
      off.push(registerFieldWriteCommand(type, field, COMMAND, gate));
      off.push(registerInspectorFieldWriter(type, field, at => gate() ? {
        command: COMMAND, args: value => ({ nodePath: at.nodePath, componentType: type, field, change: { value } }),
        resetArgs: value => ({ nodePath: at.nodePath, componentType: type, field, change: { value, reset: true } }),
      } : undefined));
    }
    release = () => off.reverse().forEach(fn => fn());
  }
  let live = true;
  return () => { if (live) { live = false; if (--owners === 0) { release?.(); release = undefined; } } };
}
