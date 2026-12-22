// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Loaded on demand by the upload flow; no widget dependency or boot work. */
import { sha256 } from '../engine/rv-sha256';
import { ShareApiError, shareApiRequest } from './rv-share-session';

export interface ShareChallenge {
  algorithm: 'SHA-256';
  challenge: string;
  salt: string;
  signature: string;
  maxnumber?: number;
}

/** ALTCHA v1 payload: base64 JSON containing SHA-256(salt + number) proof. */
export async function solveChallenge(signal?: AbortSignal): Promise<string> {
  const challenge = await shareApiRequest<ShareChallenge>({ path: '/challenge', signal });
  const max = challenge.maxnumber ?? 1_000_000;
  if (challenge.algorithm !== 'SHA-256' || !/^[a-f0-9]{64}$/i.test(challenge.challenge)
    || typeof challenge.salt !== 'string' || !challenge.signature
    || !Number.isSafeInteger(max) || max < 0 || max > 1_000_000) {
    throw new ShareApiError('invalid-altcha', 'The share service returned an unsupported bot challenge.');
  }
  const encoder = new TextEncoder();
  for (let number = 0; number <= max; number++) {
    if (signal?.aborted) throw new ShareApiError('aborted', 'Sharing was cancelled.');
    const hash = await sha256(encoder.encode(challenge.salt + number));
    const hex = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
    if (hex === challenge.challenge.toLowerCase()) {
      const payload = JSON.stringify({
        algorithm: challenge.algorithm, challenge: challenge.challenge,
        salt: challenge.salt, signature: challenge.signature, number,
      });
      return btoa(Array.from(encoder.encode(payload), b => String.fromCharCode(b)).join(''));
    }
    // Yield periodically so the dialog can repaint or cancel long challenges.
    if (number % 256 === 255) await new Promise(resolve => setTimeout(resolve, 0));
  }
  throw new ShareApiError('invalid-altcha', 'Bot verification could not be completed. Please try again.');
}
