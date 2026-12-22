// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Risk refusals describe admission, never document or seat ownership. */
export function connectRiskMessage(reason: string | undefined, port: string | number = '<port>'): string | null {
  if (reason === 'risk_not_accepted') return `CONNECT: safe use not confirmed — confirm in the CONNECT tray icon or at http://localhost:${port}/setup/risk`;
  if (reason === 'risk_reload_required') return 'Safe use confirmed — reload the page';
  return null;
}
