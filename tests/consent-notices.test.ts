// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { consentNoticeHost } from '../src/core/hmi/consent-notices';
import { CONSENT_NOTICE_ZINDEX, HMI_SHELL_ZINDEX } from '../src/core/hmi/layout-constants';

afterEach(() => document.getElementById('rv-consent-notices')?.remove());
it('stacks both notices directly above desktop bottom chrome and reserves the chip column', () => {
  const host = consentNoticeHost();
  // TopBar: 8px bottom + 22px pill; BottomBar search: 8px + 40px. Clear both by 8px.
  expect(host.style.bottom).toContain('56px');
  expect(host.style.right).not.toBe('12px');
  expect(host.style.flexDirection).toBe('column');
  const styles = host.querySelector('style')?.textContent ?? '';
  expect(styles).toContain('max-width:899px');
  expect(styles).toContain('164px');
  expect(styles).toContain('100dvh - 224px');
  expect(Number(host.style.zIndex)).toBe(CONSENT_NOTICE_ZINDEX);
  expect(CONSENT_NOTICE_ZINDEX).toBeLessThan(HMI_SHELL_ZINDEX);
});
