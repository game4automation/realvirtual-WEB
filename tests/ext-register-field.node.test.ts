// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { it, expect } from 'vitest';
import { assertCustomerInvariants } from '../scripts/_rv-customers.mjs';
const fixture = (extensions?: unknown) => ({ schemaVersion: 1, customer: 'example-co', displayName: 'Example', kind: 'standard', support: 'basic', status: 'active', contacts: [], delivery: { channel: 'hosted-link', tier: 'core', projects: [], restrictedFeatures: [], connectChannel: 'stable', mirror: null }, ...(extensions === undefined ? {} : { extensions }) });
it('defaults to disabled and accepts workspace source omission', () => {
  expect(assertCustomerInvariants(fixture()).errors.filter(s => s.includes('extensions'))).toEqual([]);
  expect(assertCustomerInvariants(fixture({ enabled: true })).errors.filter(s => s.includes('extensions'))).toEqual([]);
});
it.each([{ enabled: 'true' }, { extra: true }, { source: '../internal' }, { source: '/absolute' }, { source: 'extensions/another-co' }])('rejects malformed extension config %j', extensions => {
  expect(assertCustomerInvariants(fixture(extensions)).errors.some(s => s.includes('extensions'))).toBe(true);
});
it('doctor requires hosted source and does not warn for standard customers (option A)', () => {
  const result = assertCustomerInvariants(fixture({ enabled: true }), { deepLibraries: true });
  expect(result.errors.some(s => s.includes('Hosted extensions'))).toBe(true);
  expect(result.warnings.some(s => s.includes('extensions'))).toBe(false);
});
