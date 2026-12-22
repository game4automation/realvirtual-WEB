// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { orderProjectRows } from '../src/core/project/project-row-order';

const alpha = { id: 'a', name: 'Alpha project', date: 2 };
const zulu = { id: 'z', name: 'Zulu project', date: 3 };
const browser = { id: 'workspace-default', name: 'Browser project', date: 1 };
const rows = Object.freeze([zulu, browser, alpha]);

it('pins the browser before name sorting', () => {
  expect(orderProjectRows(rows, (a, b) => a.name.localeCompare(b.name))).toEqual([browser, alpha, zulu]);
});

it('pins the browser before date sorting', () => {
  expect(orderProjectRows(rows, (a, b) => b.date - a.date)).toEqual([browser, zulu, alpha]);
});

it('shows a matching browser first and omits it for a non-matching search', () => {
  expect(orderProjectRows(rows, undefined, row => row.name.includes('project'))).toEqual([browser, zulu, alpha]);
  expect(orderProjectRows(rows, undefined, row => row.name.includes('Alpha'))).toEqual([alpha]);
});
