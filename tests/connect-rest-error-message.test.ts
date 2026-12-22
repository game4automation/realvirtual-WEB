// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectRestErrorMessage, connectRestJson } from '../src/core/hmi/connect-rest';

afterEach(() => vi.restoreAllMocks());

describe('CONNECT REST error messages', () => {
  const refusal = {
    error: 'interface-not-enabled',
    message: 'The document lease does not allow this interface to run.',
  };
  const text = `${refusal.error}: ${refusal.message}`;

  it('keeps the code and explains the restart refusal', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify(refusal), { status: 409 }));
    await expect(connectRestJson('http://localhost:5100/config/interfaces/plc/restart', { method: 'POST' }))
      .rejects.toThrow(new Error(text));
  });

  it('keeps the optional HTTP status prefix', async () => {
    const response = new Response(JSON.stringify(refusal), { status: 409 });
    expect(await connectRestErrorMessage(response, true)).toBe(`HTTP 409: ${text}`);
  });

  it.each([
    [{ error: 'code', message: ' ' }, 'code'],
    [{ message: 'Explanation' }, 'Explanation'],
    [{ error: 'Same', message: 'Same' }, 'Same'],
    [{}, 'HTTP 409: Conflict'],
  ] as const)('handles %j without losing or repeating text', async (body, expected) => {
    const response = new Response(JSON.stringify(body), { status: 409, statusText: 'Conflict' });
    expect(await connectRestErrorMessage(response)).toBe(expected);
  });
});
