// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { Component, type ReactNode } from 'react';
import type { RVViewer } from '../rv-viewer';
import { NativeConsentDialog } from './NativeConsentDialog';
import { discardNativeRequests } from '../project/rv-native-opening-lifecycle';

class NativeConsentBoundary extends Component<{ children: ReactNode; onFailure(): void }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFailure(); }
  render() { return this.state.failed
    ? <p role="status">The native code dialog could not be loaded. Reload to try again.</p> : this.props.children; }
}
export function NativeConsentContent({ viewer }: { viewer: RVViewer }) {
  return <NativeConsentBoundary onFailure={() => discardNativeRequests(viewer.documentOpenId)}>
    <NativeConsentDialog viewer={viewer} />
  </NativeConsentBoundary>;
}
