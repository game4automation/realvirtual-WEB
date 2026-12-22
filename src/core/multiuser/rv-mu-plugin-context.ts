// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { PluginContextImpl } from '../rv-plugin-context';
import type { RVViewer } from '../rv-viewer';
import type { LeaderPublisherHost } from './rv-mu-leader-publisher';

interface MultiuserLeaderCapabilities {
  /** Read-only leader services, acquired only after scene readiness. */
  readonly multiuserLeaderHost: LeaderPublisherHost;
}

declare module '../rv-plugin-context' {
  interface PluginContext extends MultiuserLeaderCapabilities {}
  interface PluginContextImpl extends MultiuserLeaderCapabilities {}
}

// Like the USD context capabilities, this getter is installed only with its
// feature. Existing and future per-plugin contexts share the same facade.
Object.defineProperty(PluginContextImpl.prototype, 'multiuserLeaderHost', {
  configurable: true,
  get(this: PluginContextImpl): LeaderPublisherHost { return this.events as RVViewer; },
});
