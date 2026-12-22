// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { referenceEditRefusal } from '../src/core/hmi/rv-reference-edit-result';
it.each([
  [{ ok: false, reason: 'Read only' }, 'Read only'],
  [{ ok: true, value: { ok: false, reason: 'Document changed' } }, 'Document changed'],
  [{ ok: true, value: { applied: {}, rejected: [{ field: 'Target', reason: 'Ambiguous' }] } }, 'Ambiguous'],
  [{ ok: true, value: { error: 'Unavailable' } }, 'Unavailable'],
  [{ ok: true, value: { ok: false, error: 'X' } }, 'X'],
  [{ ok: false, rejected: [{ field: 'Target', reason: 'Wrong target' }] }, 'Wrong target'],
  [{ ok: true, value: { ok: false, rejected: ['Locked', { field: 'Target', reason: 'Wrong target' }] } }, 'Locked; Wrong target'],
  [{ ok: false, reason: 'Read only', error: 'Document closed', rejected: [{ reason: 'Invalid' }],
    value: { ok: false, error: 'Nested refusal' } }, 'Read only; Document closed; Invalid; Nested refusal'],
  [{ ok: false, value: { ok: false, error: 'Specific nested reason' } }, 'Specific nested reason'],
  [{ ok: false, reason: 'Same reason', error: 'Same reason' }, 'Same reason'],
  [{ ok: true, value: { ok: false } }, 'The field edit was refused.'],
  [{ ok: false, rejected: [null] }, 'The field edit was refused.'],
  [{ ok: true, value: { ok: false, rejected: [{ reason: 'Wrong target', error: 'Unavailable' }] } }, 'Wrong target; Unavailable'],
  [{ ok: true, value: { applied: { Target: null }, rejected: [] } }, null],
])('reads both registry and domain outcomes', (result, refusal) => { expect(referenceEditRefusal(result)).toBe(refusal); });
