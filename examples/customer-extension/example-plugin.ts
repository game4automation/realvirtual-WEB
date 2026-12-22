// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement, useState } from 'react';
import type { RVViewerPlugin } from '@rv/core/rv-plugin';
import type { PluginContext } from '@rv/core/rv-plugin-context';
import type { UISlotEntry } from '@rv/core/rv-ui-plugin';

export class ExamplePlugin implements RVViewerPlugin {
  readonly id = 'example-extension';
  private context: PluginContext | null = null;
  private active = false;

  // UI-local disclosure only: application actions belong in the command registry.
  readonly slots: UISlotEntry[] = [{
    slot: 'button-group',
    group: 'view',
    order: 100,
    component: () => {
      const [status, setStatus] = useState<string | null>(null);
      return createElement('button', {
        type: 'button',
        title: 'Show connection status',
        onClick: () => setStatus(status === null && this.active
          ? this.context?.connectionState ?? 'Unavailable' : null),
      }, status === null ? 'Connection status' : `Connection: ${status}`);
    },
  }];

  init(_viewer: Parameters<NonNullable<RVViewerPlugin['init']>>[0], context?: PluginContext): void {
    this.context = context ?? null;
    this.active = true;
    // No model scan: read live context getters only when needed.
  }

  onActivate(): void { this.active = true; }
  onDeactivate(): void { this.teardown(); }
  dispose(): void {
    this.teardown();
    this.context = null;
  }

  private teardown(): void {
    // Idempotent. No subscriptions, timers or model objects to release.
    this.active = false;
  }
}
