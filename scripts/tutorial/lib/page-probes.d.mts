// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/* eslint-disable @typescript-eslint/no-explicit-any */
export function probeSource(probe: any, arg?: any, deps?: any[]): string;
export function runProbe(page: any, probe: any, arg?: any, deps?: any[]): Promise<any>;
export const PROBE_DEPS: Readonly<Record<string, () => any[]>>;
export function gatherNodeBoundsRaw(arg: any, viewer?: any): any;
export function gatherFocusRaw(arg: any, viewer?: any): any;
export function gatherActivityRaw(arg: any, viewer?: any): Promise<any>;
