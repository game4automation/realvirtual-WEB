// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { CommandError, type CommandImpl } from './rv-command-registry';
import { fetchCodesys4Source, getConnectSnapshot } from './connect-store';
import { connectDocumentContext, connectForeignConfigRefusal, connectMutationRefusal } from './connect-document-lease';

export interface Codesys4SourceStatus {
  path?: string | null;
  status: 'unchanged' | 'changed';
  conflicts: { kind: string; name: string; before?: string | null; after?: string | null }[];
  error?: string | null;
  errors?: string[] | null;
  applied?: boolean;
}
export interface Codesys4SourceArgs { interfaceId: string; path: string }
export function codesys4ConnectionRefusal(): string | null {
  const s = getConnectSnapshot();
  return s.state !== 'connected' || s.gatewayUnreachable ? 'Not connected to a CONNECT gateway.' : null;
}
async function request(method: 'GET' | 'POST', args: { interfaceId: string; path?: string; apply?: boolean }, signal?: AbortSignal): Promise<Codesys4SourceStatus> {
  const response = await fetchCodesys4Source(method, args, signal);
  const body = await response.json().catch(() => null) as (Partial<Codesys4SourceStatus> & { message?: string }) | null;
  if (!response.ok) {
    throw new CommandError(body?.errors?.join('\n') || body?.message || body?.error
      || (response.status === 404 || response.status === 405 ? 'This CONNECT gateway does not support CODESYS 4 project sources.'
        : `CONNECT refused the project source (HTTP ${response.status}).`),
    body?.conflicts ? { conflicts: body.conflicts } : undefined);
  }
  if (!body || !['changed', 'unchanged'].includes(body.status ?? '') || !Array.isArray(body.conflicts)) {
    throw new CommandError('CONNECT returned an invalid CODESYS 4 source status.');
  }
  return body as Codesys4SourceStatus;
}
export function getCodesys4SourceStatus(interfaceId: string, signal?: AbortSignal): Promise<Codesys4SourceStatus> {
  return request('GET', { interfaceId }, signal);
}
const statusRefusal = (args: { interfaceId: string }): string | null => codesys4ConnectionRefusal()
  ?? (typeof args?.interfaceId !== 'string' || !args.interfaceId.trim() ? 'No interface selected.' : null);
export const codesys4SourceStatusImpl: CommandImpl<{ interfaceId: string }, Codesys4SourceStatus> = {
  enabled: (_ctx, args) => { const reason = statusRefusal(args); return reason ? { reason } : true; },
  async run(ctx, args) {
    const reason = statusRefusal(args);
    if (reason) throw new CommandError(reason, undefined, 'disabled');
    const gateway = getConnectSnapshot().serverUrl;
    const identity = connectDocumentContext();
    const result = await getCodesys4SourceStatus(args.interfaceId, ctx.signal);
    if (ctx.isCurrent?.() === false || ctx.signal?.aborted || gateway !== getConnectSnapshot().serverUrl || identity !== connectDocumentContext()) {
      throw new CommandError('The open CONNECT document changed.', undefined, 'stale');
    }
    return result;
  },
};
const refusal = (args: Codesys4SourceArgs): string | null => codesys4ConnectionRefusal() ?? connectMutationRefusal() ?? connectForeignConfigRefusal()
  ?? (typeof args?.interfaceId !== 'string' || !args.interfaceId.trim() ? 'No interface selected.'
    : typeof args.path !== 'string' || !args.path.trim() ? 'Enter the CODESYS 4 project folder on the CONNECT host.' : null);

export const codesys4SourceApplyImpl: CommandImpl<Codesys4SourceArgs, Codesys4SourceStatus> = {
  enabled: (_ctx, args) => { const reason = refusal(args); return reason ? { reason } : true; },
  async run(ctx, args) {
    const reason = refusal(args);
    if (reason) throw new CommandError(reason, undefined, 'disabled');
    const gateway = getConnectSnapshot().serverUrl;
    const identity = connectDocumentContext();
    const result = await request('POST', { interfaceId: args.interfaceId, path: args.path, apply: true }, ctx.signal);
    if (ctx.isCurrent?.() === false || ctx.signal?.aborted || gateway !== getConnectSnapshot().serverUrl || identity !== connectDocumentContext()) {
      throw new CommandError('The open CONNECT document changed.', undefined, 'stale');
    }
    if (result.error || result.errors?.length) throw new CommandError(result.errors?.join('\n') || result.error!);
    return result;
  },
};
