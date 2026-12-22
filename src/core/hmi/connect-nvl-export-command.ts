// SPDX-License-Identifier: AGPL-3.0-only
import { getConnectSnapshot } from './connect-state';
import { collectModelPlcSignals } from '../import/rv-plc-automap';
import { buildGvlExport, type GvlExportResult } from '../import/codesys-gvl-export';
import type { CommandImpl } from './rv-command-registry';
import { CommandError } from './rv-command-registry';
import { needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from './usage-gate';

export interface ConnectNvlExportArgs {
  interfaceId: string;
  floatType?: 'REAL' | 'LREAL';
  senderAddress?: string;
  listIdPlcToTwin?: number;
  listIdTwinToPlc?: number;
  intervalMs?: number;
  exclude?: string[];
}

function targetInterface(args: ConnectNvlExportArgs) {
  const target = getConnectSnapshot().interfaces.find(i => i.id === args?.interfaceId);
  if (!target || target.type !== 'Udp' || target.udp?.framing !== 'CodesysNvl') throw new Error('Target must be a Udp CODESYS NVL interface.');
  return target;
}

function proposal(viewer: Parameters<typeof collectModelPlcSignals>[0], args: ConnectNvlExportArgs): GvlExportResult {
  const target = targetInterface(args), udp = target.udp!;
  const lists = udp.nvlLists ?? [];
  const defaultId = (direction: 'Receive' | 'Send', fallback: number) => {
    const matches = lists.filter(l => l.direction === direction);
    return matches.length === 1 ? matches[0].listId : fallback;
  };
  const listIdPlcToTwin = args.listIdPlcToTwin ?? defaultId('Receive', 1);
  const listIdTwinToPlc = args.listIdTwinToPlc ?? defaultId('Send', 2);
  if (lists.some(l => l.listId === listIdPlcToTwin && l.direction !== 'Receive' || l.listId === listIdTwinToPlc && l.direction !== 'Send')) throw new Error('List ID already belongs to the other direction.');
  const result = buildGvlExport(collectModelPlcSignals(viewer), {
    interfaceName: typeof target.name === 'string' && target.name ? target.name : target.id, floatType: args.floatType ?? 'REAL',
    listIdPlcToTwin, listIdTwinToPlc, intervalMs: args.intervalMs ?? 50, minGapMs: 20,
    senderAddress: args.senderAddress ?? (/^(localhost|127(?:\.\d+){3}|\[?::1\]?)$/i.test(udp.remoteHost) ? '127.0.0.1' : ''),
    senderPort: udp.localPort, receiverPort: udp.remotePort, exclude: args.exclude ?? [],
  });
  const collisions: string[] = [];
  for (const file of result.files) {
    for (const signal of file.signals) {
      if (getConnectSnapshot().interfaces.some(i => i.signals.some(s => s.name === signal.name && (i.id !== target.id || !s.protocolAddress?.startsWith(`${file.list.listId}/`))))) collisions.push(`Signal name collision: ${signal.name}.`);
    }
  }
  if (collisions.length) throw new Error(collisions.join('\n'));
  return result;
}

export const connectNvlExportImpl: CommandImpl<ConnectNvlExportArgs, GvlExportResult> = {
  // The rule lives in the command (commands-mcp 1): enabled() validates the whole proposal, so the
  // disabled tooltip and an agent's refusal are the same text. Computing it sends nothing; the
  // terms gate for the data-sending export stays in run(), before the proposal.
  enabled: (ctx, args) => { try { proposal(ctx.viewer, args); return true; } catch (e) { return { reason: (e as Error).message }; } },
  run: async (ctx, args) => {
    if (needsTermsForAction() && !await requireTermsForAction('Export NVL configuration')) throw new CommandError(TERMS_REFUSAL, undefined, 'disabled');
    return proposal(ctx.viewer, args);
  },
};
