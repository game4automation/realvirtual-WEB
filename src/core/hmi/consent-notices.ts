// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { MOBILE_BREAKPOINT } from '../../hooks/mobile-breakpoint';
import { CONSENT_NOTICE_ZINDEX } from './layout-constants';
/** Shared flow layout keeps both notices above bottom chrome and away from the demo chip. */
export function consentNoticeHost(): HTMLElement {
  let host = document.getElementById('rv-consent-notices');
  if (!host) {
    host = document.createElement('div');
    host.id = 'rv-consent-notices';
    // TopBar's view pill: bottom 8 + height 22 (action-group.tsx). BottomBar's
    // search pill is taller: bottom 8 + minHeight 40. Clear both with an 8px gap.
    // Reserve the demo link's right column (bottom 38, right 8 in index.html).
    host.style.cssText = `position:fixed;left:58px;right:360px;bottom:calc(56px + env(safe-area-inset-bottom, 0px));z-index:${CONSENT_NOTICE_ZINDEX};display:flex;flex-direction:column;align-items:flex-start;gap:6px;pointer-events:none;max-height:calc(100dvh - 68px);overflow:auto`;
    const style = document.createElement('style');
    style.textContent = `
      body:not(:has(#rv-demo-notice)) #rv-consent-notices { right:12px !important; }
      @media (hover:none) and (pointer:coarse) {
        #rv-consent-notices { bottom:calc(60px + env(safe-area-inset-bottom, 0px)) !important; }
      }
      @media (max-width:${MOBILE_BREAKPOINT - 1}px) {
        /* Bottom tools, search (60 + 44), then the 44px demo link at 112.
           Clear its top by 8px; keep the top controls clear in landscape too. */
        #rv-consent-notices { left:12px !important; right:12px !important; bottom:calc(164px + env(safe-area-inset-bottom, 0px)) !important; max-height:calc(100dvh - 224px - env(safe-area-inset-bottom, 0px) - env(safe-area-inset-top, 0px)) !important; }
      }`;
    host.append(style);
    document.body.append(host);
  }
  return host;
}
