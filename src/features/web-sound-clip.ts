// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Shared by the editor import and the on-demand audio engine. No network URLs.
export const MAX_SOUND_BYTES = 1024 * 1024;
export const SOUND_TOO_LARGE = 'Event sound exceeds the 1 MiB limit';

function audioMime(bytes: Uint8Array): string {
  if (!bytes.length || bytes.length > MAX_SOUND_BYTES) throw new Error(bytes.length ? SOUND_TOO_LARGE : 'Empty event sound');
  const header = String.fromCharCode(...bytes.subarray(0, 12));
  if (header.startsWith('RIFF') && header.slice(8) === 'WAVE') return 'audio/wav';
  if (header.startsWith('OggS')) return 'audio/ogg';
  if (header.startsWith('ID3') || (bytes[0] === 255 && (bytes[1] & 0xe6) === 0xe2)) return 'audio/mpeg';
  throw new Error('Expected MP3, Ogg or WAV audio');
}

export function embeddedSound(bytes: Uint8Array): string {
  const mime = audioMime(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return 'data:' + mime + ';base64,' + btoa(binary);
}

export function soundBytes(uri: string): Uint8Array<ArrayBuffer> {
  const prefix = /^data:audio\/(mpeg|mp3|ogg|wav|x-wav);base64,/i.exec(uri);
  if (!prefix) throw new Error('Expected an embedded MP3, Ogg or WAV audio data URI');
  if (uri.length - prefix[0].length > Math.ceil(MAX_SOUND_BYTES / 3) * 4) throw new Error(SOUND_TOO_LARGE);
  const bytes = Uint8Array.from(atob(uri.slice(prefix[0].length)), c => c.charCodeAt(0));
  const mime = audioMime(bytes);
  const format = prefix[1].toLowerCase().replace('x-wav', 'wav').replace('mp3', 'mpeg');
  if (mime !== 'audio/' + format) throw new Error('Audio type does not match the file header');
  return bytes;
}
