// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { SHARE_TERMS_VERSION } from '../src/core/share/rv-share-session';
import { SHARE_TERMS_TEXT } from '../src/core/share/rv-share-terms-text';

const WORDING_PIN = {
  version: '2026-11-09b',
  sha256: '9d9deec06750b910684e119baa8c6f96d4e4d6cdfa97e1a396ab093ce6503797',
};

describe('Share terms text', () => {
  it('uses the consent version', () => {
    expect(SHARE_TERMS_TEXT.version).toBe(SHARE_TERMS_VERSION);
  });

  it('contains exactly sections 16.1 through 16.10 with headings and bodies', () => {
    expect(SHARE_TERMS_TEXT.sections.map(section => section.id)).toEqual(
      Array.from({ length: 10 }, (_, index) => `16.${index + 1}`),
    );
    for (const section of SHARE_TERMS_TEXT.sections) {
      expect(section.heading.trim().length).toBeGreaterThan(0);
      expect(section.body.trim().length).toBeGreaterThan(0);
    }
  });

  it('pins the wording together with its version', () => {
    const message = 'The terms wording changed: bump SHARE_TERMS_VERSION and update the pin.';
    const sha256 = createHash('sha256').update(JSON.stringify(SHARE_TERMS_TEXT.sections)).digest('hex');
    expect({ version: SHARE_TERMS_VERSION, sha256 }, message).toEqual(WORDING_PIN);
  });

  it('includes the retention, provider and End-User wording', () => {
    const fullText = JSON.stringify(SHARE_TERMS_TEXT);
    for (const phrase of ['30 days', 'Bunny.net', 'End-User']) {
      expect(fullText).toContain(phrase);
    }
  });
});
