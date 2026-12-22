// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { createRoot } from 'react-dom/client';
import { useState } from 'react';
import { consentNoticeHost } from './consent-notices';
import { TERMS_URL } from './terms-consent-store';
import { hasSeenTermsNotice, markTermsNoticeSeen } from './terms-notice-store';
import { hasWelcomeModalShown, useWelcomeModalOpen, useWelcomeWillShow } from './welcome-modal-store';

function DeferredTermsNotice({ onDismiss }: { onDismiss: () => void }) {
  const welcomeExpected = useWelcomeWillShow();
  const welcomeOpen = useWelcomeModalOpen();
  const [dismissed, setDismissed] = useState(hasSeenTermsNotice);
  if (dismissed || welcomeExpected || welcomeOpen || hasWelcomeModalShown()) return null;
  const dismiss = () => {
    markTermsNoticeSeen();
    setDismissed(true);
    // Let React finish the click before unmounting its root.
    setTimeout(onDismiss, 0);
  };
  const buttonStyle = {
    minWidth: 44, minHeight: 44, padding: '0 8px', border: 0,
    background: 'transparent', color: '#4fc3f7', cursor: 'pointer', font: 'inherit',
  };
  return (
    <div role="region" aria-label="Terms of use" style={{
      display: 'flex', alignItems: 'center', gap: 8, padding: '4px 8px 4px 12px',
      pointerEvents: 'auto', background: '#202020', color: 'white', borderRadius: 4,
      font: '12px/1.5 sans-serif',
    }}>
      <span style={{ flex: 1 }}>
        By using the demo you agree to the <a style={{ color: '#4fc3f7' }} href={TERMS_URL} target="_blank" rel="noopener noreferrer">terms of use</a>.
      </span>
      <div style={{ display: 'flex', flexShrink: 0 }}>
        <button type="button" onClick={dismiss} style={buttonStyle}>OK</button>
        <button type="button" aria-label="Close" onClick={dismiss} style={buttonStyle}>&times;</button>
      </div>
    </div>
  );
}

export function showDeferredTermsNotice(): () => void {
  if (hasSeenTermsNotice()) return () => {};
  const el = document.createElement('div');
  el.id = 'rv-deferred-terms-root';
  el.style.cssText = 'width:100%;max-width:720px';
  consentNoticeHost().append(el);
  const root = createRoot(el);
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    root.unmount();
    el.remove();
  };
  root.render(<DeferredTermsNotice onDismiss={remove} />);
  return remove;
}
