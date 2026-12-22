// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { parseNvlTelegramDetails } from '../src/core/hmi/connect/nvl-telegram-details';
import { NVL_STATUS_DETAILS } from './fixtures/connect-nvl-status';

describe('parseNvlTelegramDetails', () => {
  it('reads the full gateway payload without modifying it', () => {
    const before = structuredClone(NVL_STATUS_DETAILS);
    expect(parseNvlTelegramDetails(NVL_STATUS_DETAILS)).toEqual({
      lists: [
        { name: 'PlcToTwin', listId: 101, direction: 'Receive', telegramsReceived: 0,
          telegramsSent: 0, completeImages: 0, layoutMismatches: 0, lastCompleteAgeMs: undefined },
        { name: 'TwinToPlc', listId: 102, direction: 'Send', telegramsReceived: 0,
          telegramsSent: 310, completeImages: 0, layoutMismatches: 0, lastCompleteAgeMs: undefined },
      ],
      lastSender: '127.0.0.1:50321', foreignTelegrams: 42, foreignListIds: [1], invalidDatagrams: 0,
    });
    expect(NVL_STATUS_DETAILS).toEqual(before);
  });

  it('accepts an older payload without foreignLists', () => {
    const { foreignLists: _, ...older } = NVL_STATUS_DETAILS;
    expect(parseNvlTelegramDetails(older)).toMatchObject({ foreignTelegrams: 42, foreignListIds: [] });
  });

  it.each([null, undefined, 'garbage', 42, [], {}, { framing: 'CodesysNvl' }, { lists: null }, { lists: 'bad' }, { framing: 'Raw', lists: [] }])(
    'ignores an unusable payload: %j', value => {
      expect(() => parseNvlTelegramDetails(value)).not.toThrow();
      expect(parseNvlTelegramDetails(value)).toBeUndefined();
    },
  );

  it('skips malformed rows and keeps missing counters unknown', () => {
    const parsed = parseNvlTelegramDetails({ lists: [null, 'bad', {}, { direction: 'Other' }, { direction: 'Receive' }] });
    expect(parsed?.lists).toEqual([{ name: 'NVL list', direction: 'Receive', listId: undefined,
      telegramsReceived: undefined, telegramsSent: undefined, completeImages: undefined,
      layoutMismatches: undefined, lastCompleteAgeMs: undefined }]);
  });

  it('rejects invalid numbers, names and senders without coercing them', () => {
    const parsed = parseNvlTelegramDetails({
      lastSender: {}, foreignTelegrams: -1, invalidDatagrams: '4',
      lists: [{ direction: 'Receive', name: 7, listId: -1, telegramsReceived: '12',
        telegramsSent: Infinity, completeImages: NaN, layoutMismatches: 1.5, lastCompleteAgeMs: -4 }],
      foreignLists: [null, 'bad', {}, { listId: '1' }, { listId: -1 }, { listId: 1 }, { listId: 2 }, { listId: 1 }],
    });
    expect(parsed).toMatchObject({ lastSender: undefined, foreignTelegrams: undefined,
      invalidDatagrams: undefined, foreignListIds: [1, 2] });
    expect(parsed?.lists[0]).toEqual({ name: 'NVL list', direction: 'Receive', listId: undefined,
      telegramsReceived: undefined, telegramsSent: undefined, completeImages: undefined,
      layoutMismatches: undefined, lastCompleteAgeMs: undefined });
  });

  it('retains a fractional age and tolerates malformed foreignLists', () => {
    expect(parseNvlTelegramDetails({ lists: [{ direction: 'Receive', lastCompleteAgeMs: 425.5 }], foreignLists: {} }))
      .toMatchObject({ lists: [{ lastCompleteAgeMs: 425.5 }], foreignListIds: [] });
  });
});
