// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { diagnosticsReportImpl } from '../src/core/diagnostics/rv-diagnostics-report-command';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import type { DiagnosticsDialogProps } from '../src/core/hmi/DiagnosticsDialog';
import * as client from '../src/core/diagnostics/rv-diagnostics-send';
import { getInstructions, _resetStoreForTests } from '../src/core/hmi/instruction-store';

vi.mock('../src/core/diagnostics/rv-diagnostics-send', async original => ({
  ...await original<typeof client>(),
  supportsDiagnosticsSend: vi.fn().mockResolvedValue(true),
  prepareDiagnosticsImages: vi.fn().mockResolvedValue([]),
  prefillDiagnosticsContact: vi.fn().mockResolvedValue({ email: 'user@example.com', licenseId: null }),
  createDiagnosticsSnapshot: vi.fn().mockResolvedValue({ snapshotId: 'snapshot' }),
  sendDiagnosticsSnapshot: vi.fn().mockResolvedValue({ ticketId: 'DX-test', customerProjectLink: 'https://portal.example/p/test' }),
}));
vi.mock('../src/core/hmi/DiagnosticsDialog', () => ({
  DiagnosticsDialog: (props: DiagnosticsDialogProps) => createElement('div', null,
    createElement('span', null, props.note),
    createElement('button', { onClick: () => props.onSent?.({ ticketId: 'DX-dialog', expiresAt: '', customerProjectLink: 'https://portal.example/p/test' }) }, 'Send report'),
    createElement('button', { onClick: props.onClose }, 'Cancel report')),
}));
const ctx = { signal: new AbortController().signal } as CommandContext;
afterEach(() => { vi.clearAllMocks(); _resetStoreForTests(); });

describe('diagnostics.report', () => {
  it('prepares the existing screenshot envelope and data URLs and enforces the image limit', async () => {
    const actual = await vi.importActual<typeof client>('../src/core/diagnostics/rv-diagnostics-send');
    const canvas = document.createElement('canvas'); canvas.width = 3000; canvas.height = 10;
    const url = canvas.toDataURL('image/png');
    const images = await actual.prepareDiagnosticsImages([url, { __rvImage: { data: url.split(',')[1], mimeType: 'image/png' } }]);
    expect(images).toHaveLength(2);
    const decoded = await createImageBitmap(new Blob([Uint8Array.from(atob(images[0].dataBase64), char => char.charCodeAt(0))]));
    expect(decoded.width).toBe(2560); decoded.close();
    await expect(actual.prepareDiagnosticsImages(Array.from({ length: 6 }, () => url))).rejects.toMatchObject({ code: 'images-invalid' });
    await expect(actual.prepareDiagnosticsImages([new Blob(['not an image'])])).rejects.toMatchObject({ code: 'images-invalid' });
  });
  it('refuses direct sending without the user’s explicit confirmation for every origin', () => {
    for (const origin of ['ui', 'mcp', 'shortcut'] as const) {
      expect(diagnosticsReportImpl.enabled({ ...ctx, origin }, { send: true })).toEqual({ reason: "needs the user's explicit yes", kind: 'refused' });
    }
    expect(client.createDiagnosticsSnapshot).not.toHaveBeenCalled();
  });
  it('sends an agent report with the literal confirmation and shows a notice', async () => {
    const args = { send: true, note: 'Problem', userConfirmation: 'Yes, send this report.' };
    expect(diagnosticsReportImpl.enabled(ctx, args)).toBe(true);
    expect(await diagnosticsReportImpl.run(ctx, args)).toEqual({ ticketId: 'DX-test', customerProjectLink: 'https://portal.example/p/test' });
    expect(client.createDiagnosticsSnapshot).toHaveBeenCalledWith(15, 'Problem', 'user@example.com', null, ctx.signal,
      expect.objectContaining({ senderKind: 'agent', userConfirmation: args.userConfirmation }));
    expect(getInstructions().some(item => item.text === 'Report sent by AI agent – DX-test')).toBe(true);
  });
  it.each(['Send report', 'Cancel report'])('dialog mode resolves on %s', async label => {
    const pending = diagnosticsReportImpl.run(ctx, { note: 'Prefilled note' });
    // The dialog opens through a lazy import; under load the default 1 s wait was too short (flake 11.12.2026).
    await screen.findByText('Prefilled note', {}, { timeout: 5000 });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: label })); await pending; });
    expect(await pending).toEqual(label === 'Send report'
      ? { ticketId: 'DX-dialog', customerProjectLink: 'https://portal.example/p/test' } : { cancelled: true });
    expect(client.sendDiagnosticsSnapshot).not.toHaveBeenCalled();
  });
});
