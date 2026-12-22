// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Eager secret capture and public API; encrypted-content UI loads on demand. */
import type { RVAppConfig } from '../rv-app-config';
import type { DecryptModelDataOptions } from './password-gate-body';
import { initFragmentSecret, takeHashPassword } from './password-gate-state';
import { isEncryptedEnvelope } from '../persistence/rv-crypto-format';

export { initFragmentSecret, getFragmentSecret, resetFragmentSecretForTests, GATE_TITLE, GATE_SUBTITLE } from './password-gate-state';
export { ShareDecryptError } from '../share/rv-share-decrypt';
export type { DecryptModelDataOptions } from './password-gate-body';

export async function decryptModelData(data: ArrayBuffer, opts: DecryptModelDataOptions = {}): Promise<ArrayBuffer> {
  if (!isEncryptedEnvelope(new Uint8Array(data))) return data;
  const gate = await import('./password-gate-body');
  return gate.decryptModelData(data, opts);
}

export async function requireHostedPassword(cfg: RVAppConfig): Promise<void> {
  initFragmentSecret();
  // Ordinary boots must not fetch the gate body. Link-key declarations still need
  // its terminal refusal when the encryption probe is missing or disabled.
  if (cfg.encryption?.mode === 'link-key') takeHashPassword();
  else if (!cfg.encryption?.enabled || !cfg.encryption.probe) return;
  const gate = await import('./password-gate-body');
  return gate.requireHostedPassword(cfg);
}
