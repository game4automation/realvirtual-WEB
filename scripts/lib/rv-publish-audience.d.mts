// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

type HostingGate = 'hosting.partnerInit' | 'hosting.unpublish' | 'hosting.partnerPurge';
export function publishAudience(): 'customer' | 'dev';
export function publishGateOpen(id: HostingGate): boolean;
export function requirePublishGate(id: HostingGate): void;
