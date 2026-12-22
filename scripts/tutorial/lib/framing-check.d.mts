// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Declarations for the plain-JS module (batch 11: the tests import it under tsconfig.full.json).
/* eslint-disable @typescript-eslint/no-explicit-any */
export function focusPose(args: Record<string, any>): any;
export function projectBox(min: any, max: any, view: any, proj: any): any;
export function expectVisibleVerdict(raw: any, options?: { minScreenFraction?: number; require?: string }): any;
export function expectActivityVerdict(raw: any, options?: { kind?: string; minCount?: number; inView?: boolean }): any;
