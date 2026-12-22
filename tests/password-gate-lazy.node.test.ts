// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { decryptModelData, requireHostedPassword } from '../src/core/hmi/password-gate';

const gate = vi.hoisted(() => ({ loaded: vi.fn(), hosted: vi.fn(), decrypt: vi.fn() }));
vi.mock('../src/core/hmi/password-gate-body', () => {
  gate.loaded();
  return { requireHostedPassword: gate.hosted, decryptModelData: gate.decrypt };
});

describe('password gate body loading', () => {
  it('does not load presentation or decryption for ordinary boots and plain bytes', async () => {
    await requireHostedPassword({});
    await requireHostedPassword({ encryption: { enabled: false, probe: 'unused' } });
    await requireHostedPassword({ encryption: { enabled: true } });
    const plain = new Uint8Array([1, 2, 3]).buffer;
    expect(await decryptModelData(plain)).toBe(plain);
    expect(gate.loaded).not.toHaveBeenCalled();
  });

  it('loads terminal link-key refusals even without an enabled encryption probe', async () => {
    const config = { encryption: { enabled: false, mode: 'link-key' as const } };
    await requireHostedPassword(config);
    expect(gate.loaded).toHaveBeenCalledTimes(1);
    expect(gate.hosted).toHaveBeenCalledWith(config);
  });

  it('forwards encrypted content and cancellation options to the same cached body', async () => {
    const config = { encryption: { enabled: true, probe: 'encrypted' } };
    await requireHostedPassword(config);
    expect(gate.hosted).toHaveBeenLastCalledWith(config);
    const encrypted = new Uint8Array([0x52, 0x56, 0x45, 0x31, 0, 0, 0, 0]).buffer;
    const plain = new ArrayBuffer(1);
    gate.decrypt.mockResolvedValueOnce(plain);
    const options = { cancellable: true };
    expect(await decryptModelData(encrypted, options)).toBe(plain);
    expect(gate.decrypt).toHaveBeenCalledWith(encrypted, options);
    expect(gate.loaded).toHaveBeenCalledTimes(1);
  });
});
