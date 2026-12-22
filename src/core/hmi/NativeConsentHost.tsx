// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useViewer } from '../../hooks/use-viewer';
import { nativeConsentRevision, subscribeNativeConsent } from '../project/rv-native-consent-events';
import { discardNativeRequests } from '../project/rv-native-lifecycle-hooks';

/** Mounted outside mode branches. No dialog, grants or generator in the startup graph. */
export function NativeConsentHost() {
  const viewer = useViewer();
  const revision = useSyncExternalStore(subscribeNativeConsent, nativeConsentRevision, nativeConsentRevision);
  const [content, setContent] = useState<typeof import('./NativeConsentContent')>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!revision) return;
    let current = true;
    void import('./NativeConsentContent').then(m => { if (current) setContent(m); }, () => {
      if (current) { discardNativeRequests(viewer.documentOpenId); setFailed(true); }
    });
    return () => { current = false; };
  }, [!!revision, viewer]);
  useEffect(() => () => discardNativeRequests(viewer.documentOpenId), [viewer]);
  if (failed) return <p role="status">The native code dialog could not be loaded. Reload to try again.</p>;
  return content ? <content.NativeConsentContent viewer={viewer} /> : null;
}
