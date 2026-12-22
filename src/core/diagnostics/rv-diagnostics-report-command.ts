// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandImpl } from '../hmi/rv-command-registry';
import {
  createDiagnosticsSnapshot, prefillDiagnosticsContact, prepareDiagnosticsImages,
  sendDiagnosticsSnapshot, supportsDiagnosticsSend,
  type DiagnosticsImage, type DiagnosticsImageReference, type DiagnosticsKind,
  type DiagnosticsTicket, type DiagnosticsWindow,
} from './rv-diagnostics-send';

export interface DiagnosticsReportArgs {
  kind?: DiagnosticsKind; note?: string; images?: DiagnosticsImageReference[];
  minutes?: DiagnosticsWindow; send?: boolean; userConfirmation?: string;
}
export type DiagnosticsReportResult = Pick<DiagnosticsTicket, 'ticketId' | 'customerProjectLink'> | { cancelled: true };

function isImageReference(value: unknown): boolean {
  if (typeof value === 'string') return true;
  if (!value || typeof value !== 'object') return false;
  if ('savedPath' in value && typeof value.savedPath === 'string') return true;
  if (!('__rvImage' in value) || !value.__rvImage || typeof value.__rvImage !== 'object') return false;
  return 'data' in value.__rvImage && typeof value.__rvImage.data === 'string'
    && 'mimeType' in value.__rvImage && typeof value.__rvImage.mimeType === 'string';
}

/** A command-owned mount keeps the dialog lazy without adding a protected host import. */
export async function openDiagnosticsReportDialog(args: DiagnosticsReportArgs, images: DiagnosticsImage[], signal?: AbortSignal): Promise<DiagnosticsReportResult> {
  const [{ createRoot }, { createElement }, { DiagnosticsDialog }, { ThemeProvider }, { rvDarkTheme }] = await Promise.all([
    import('react-dom/client'), import('react'), import('../hmi/DiagnosticsDialog'),
    import('@mui/material/styles'), import('../hmi/theme'),
  ]);
  signal?.throwIfAborted();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  return new Promise(resolve => {
    let settled = false;
    const finish = (result: DiagnosticsReportResult) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', cancel);
      resolve(result);
      queueMicrotask(() => { root.unmount(); host.remove(); });
    };
    const cancel = () => finish({ cancelled: true });
    signal?.addEventListener('abort', cancel, { once: true });
    root.render(createElement(ThemeProvider, { theme: rvDarkTheme }, createElement(DiagnosticsDialog, {
      open: true, mode: 'send', kind: args.kind, note: args.note, minutes: args.minutes, images,
      onClose: cancel, onSent: ticket => finish({ ticketId: ticket.ticketId, customerProjectLink: ticket.customerProjectLink }),
    })));
  });
}

export const diagnosticsReportImpl: CommandImpl<DiagnosticsReportArgs, DiagnosticsReportResult> = {
  enabled: (_ctx, args) => {
    if (args.send && (typeof args.userConfirmation !== 'string' || args.userConfirmation.trim().length < 3 || args.userConfirmation.length > 500)) {
      return { reason: "needs the user's explicit yes", kind: 'refused' };
    }
    if ((args.kind !== undefined && !['problem', 'suggestion'].includes(args.kind))
      || (args.note !== undefined && (typeof args.note !== 'string' || args.note.length > 2000))
      || (args.minutes !== undefined && ![5, 15, 30, 60].includes(args.minutes))
      || (args.send !== undefined && typeof args.send !== 'boolean')
      || (args.images !== undefined && (!Array.isArray(args.images) || args.images.length > 5
        || args.images.some(image => !isImageReference(image))))) {
      return { reason: 'Invalid report arguments', kind: 'invalid-args' };
    }
    if (!args.send && args.userConfirmation !== undefined) return { reason: 'userConfirmation is only allowed with send:true', kind: 'invalid-args' };
    return true;
  },
  run: async (ctx, args) => {
    if (!await supportsDiagnosticsSend(ctx.signal)) throw new Error('Sending reports needs CONNECT. Use Save file instead.');
    const images = await prepareDiagnosticsImages(args.images ?? []);
    ctx.signal?.throwIfAborted();
    if (!args.send) return openDiagnosticsReportDialog(args, images, ctx.signal);
    const contact = await prefillDiagnosticsContact(ctx.signal);
    const snapshot = await createDiagnosticsSnapshot(args.minutes ?? 15, args.note ?? '', contact.email ?? '', contact.licenseId, ctx.signal, {
      kind: args.kind ?? 'problem', includeLog: args.kind !== 'suggestion', images,
      senderKind: 'agent', userConfirmation: args.userConfirmation,
    });
    const ticket = await sendDiagnosticsSnapshot(snapshot, ctx.signal);
    const { showInstruction } = await import('../hmi/instruction-store');
    showInstruction({ id: 'diagnostics-agent-report', text: `Report sent by AI agent – ${ticket.ticketId}`, anchor: { kind: 'edge', edge: 'bottom' }, style: 'toast', source: 'diagnostics', dismissible: true });
    return { ticketId: ticket.ticketId, customerProjectLink: ticket.customerProjectLink ?? contact.customerProjectLink };
  },
};
