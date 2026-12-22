// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Component, lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react';
import { useOptionalViewer } from '../../hooks/use-viewer';
import { registerCodeConsentHost, usePendingCodeConsent } from '../project/rv-code-consent';

const ScriptConsentDialog = lazy(() => import('./ScriptConsentDialog')
  .then(m => ({ default: m.ScriptConsentDialog })));

class ConsentErrorBoundary extends Component<{ children: ReactNode; onError(): void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onError(); }
  render() {
    return this.state.failed
      ? <p role="status">The script consent dialog could not be loaded. Reload to try again.</p>
      : this.props.children;
  }
}

/** Eager in every mode; only the dialog body waits for an import. */
export function ScriptConsentHost() {
  const viewer = useOptionalViewer();
  const request = usePendingCodeConsent(viewer);
  const requested = useRef(false);
  const [failed, setFailed] = useState(false);
  const unregister = useRef<(() => void) | null>(null);
  // Register before the lazy chunk loads. Failure and unmount both release
  // this exact host, including its viewer's startup questions.
  useEffect(() => {
    if (failed) return;
    const release = registerCodeConsentHost('script', viewer);
    unregister.current = release;
    return () => { release(); unregister.current = null; };
  }, [failed, viewer]);
  if (request && request.kind !== 'project') requested.current = true;
  if (!requested.current) return null;
  // Retain the body after the first question for MUI's closing transition and
  // focus restoration. The host above owns registration for this mounted body.
  return <ConsentErrorBoundary onError={() => {
    // Unregister synchronously: pending script/attach questions resolve false,
    // queued project questions can proceed, and subsequent scripts fail closed.
    unregister.current?.();
    setFailed(true);
  }}><Suspense fallback={null}><ScriptConsentDialog registerHost={false} /></Suspense></ConsentErrorBoundary>;
}
