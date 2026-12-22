// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect } from 'react';
import { fetchLicenseStatus, getLicenseSnapshot, hasPendingLicenseRegistration, type LicenseStatus } from './license-store';

// Several registration hosts can be open together. They share one settled-request poll per gateway.
const polls = new Map<string, { users: number; stop: () => void }>();

export function usePendingLicensePoll(serverUrl: string, status: LicenseStatus | null, enabled: boolean): void {
  const pending = enabled && hasPendingLicenseRegistration(status);
  useEffect(() => {
    if (!pending) return;
    const existing = polls.get(serverUrl);
    if (existing) {
      existing.users++;
      return () => { if (--existing.users === 0) { existing.stop(); polls.delete(serverUrl); } };
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      if (controller.signal.aborted || !hasPendingLicenseRegistration(getLicenseSnapshot().status)) return;
      timer = setTimeout(async () => {
        await fetchLicenseStatus(serverUrl, controller.signal);
        schedule();
      }, 3000);
    };
    const poll = { users: 1, stop: () => {
      clearTimeout(timer);
      controller.abort();
    } };
    polls.set(serverUrl, poll);
    schedule();
    return () => { if (--poll.users === 0) { poll.stop(); polls.delete(serverUrl); } };
  }, [serverUrl, pending]);
}
