// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { parseDracoArguments, PUBLISH_DRACO_CHANNEL_DEFAULT, PUBLISH_DRACO_THRESHOLD_BYTES, resolveCompress } from '../scripts/lib/rv-publish-draco.mjs';
import type { PublishChannel, PublishDracoChannelDefault } from '../scripts/lib/rv-publish-draco.mjs';

const THRESHOLD = 1024;
const ACCEPTED_CHANNEL_DEFAULT = Object.freeze({ demo: true, hosted: true, delivery: false });

describe('publish compression resolution (plan-2469, 9.8)', () => {
  it('ships with every channel default disabled until Phase 4 acceptance', () => {
    expect(PUBLISH_DRACO_CHANNEL_DEFAULT).toEqual({ demo: false, hosted: false, delivery: false });
    expect(Object.isFrozen(PUBLISH_DRACO_CHANNEL_DEFAULT)).toBe(true);
  });

  it('parses a single shared run override; simultaneous flags are an error', () => {
    expect(parseDracoArguments([])).toBeUndefined();
    expect(parseDracoArguments(['--draco'])).toBe(true);
    expect(parseDracoArguments(['--no-draco'])).toBe(false);
    expect(() => parseDracoArguments(['--draco', '--no-draco'])).toThrow(/cannot be combined/);
    expect(() => parseDracoArguments(['--no-draco', '--draco'])).toThrow(/cannot be combined/);
  });
  // Exhaustive product for both the shipped and post-acceptance defaults:
  // all valid settings/channels, both threshold sides and its exact boundary.
  for (const channelDefault of [undefined, ACCEPTED_CHANNEL_DEFAULT]) {
    describe(channelDefault ? 'post-acceptance defaults via test seam' : 'shipped defaults without override', () => {
      for (const channel of ['demo', 'hosted', 'delivery'] as const) {
        for (const doc of [undefined, true, false]) {
          for (const cli of [undefined, true, false, 'on', 'off', 'auto'] as const) {
            for (const customer of [undefined, 'on', 'off'] as const) {
              for (const project of [undefined, 'auto', 'on', 'off'] as const) {
                for (const sizeBytes of [THRESHOLD - 1, THRESHOLD, THRESHOLD + 1]) {
                  it(`${channel} doc=${doc} cli=${cli} customer=${customer} project=${project} bytes=${sizeBytes}`, () => {
                    const choices = [
                      { source: 'document', applies: doc === false, enabled: false },
                      { source: 'cli', applies: cli !== undefined && cli !== 'auto', enabled: cli === true || cli === 'on' },
                      { source: 'customer', applies: channel === 'delivery' && customer !== undefined, enabled: customer === 'on' },
                      { source: 'project', applies: project === 'on' || project === 'off', enabled: project === 'on' },
                      { source: 'channel-default', applies: true, enabled: channelDefault ? channel !== 'delivery' : false },
                    ];
                    const chosen = choices.find(choice => choice.applies)!;
                    const expected = !chosen.enabled
                      ? { decision: 'raw', source: chosen.source, reason: chosen.source === 'channel-default' ? 'channel-default-off' : 'opt-out' }
                      : sizeBytes < THRESHOLD ? { decision: 'raw', source: chosen.source, reason: 'below-threshold' }
                        : { decision: 'draco', source: chosen.source };
                    const input = { channel, channelDefault, sizeBytes, thresholdBytes: THRESHOLD, doc: { compress: doc }, cli,
                      customer: { delivery: { compress: customer } }, project: { settings: { compress: project } } };
                    const before = JSON.stringify(input);
                    expect(resolveCompress(input)).toEqual(expected);
                    expect(JSON.stringify(input)).toBe(before);
                  });
                }
              }
            }
          }
        }
      }
    });
  }

  it('treats invalid stored settings as auto and reports warnings without side effects', () => {
    expect(resolveCompress({ channel: 'demo', sizeBytes: THRESHOLD, thresholdBytes: THRESHOLD, doc: { compress: 'off' },
      project: { settings: { compress: true } } })).toMatchObject({
      decision: 'raw', source: 'channel-default', reason: 'channel-default-off',
      warnings: [expect.stringContaining('document'), expect.stringContaining('settings.compress')],
    });
    expect(resolveCompress({ channel: 'delivery', sizeBytes: THRESHOLD, thresholdBytes: THRESHOLD, customer: { delivery: { compress: 'auto' } },
      project: { settings: { compress: 'on' } } })).toMatchObject({ decision: 'draco', source: 'project', warnings: [expect.stringContaining('delivery.compress')] });
  });

  it('uses the 5 MiB threshold when no override is supplied', () => {
    const defaultThreshold = 5 * 1024 * 1024;
    expect(PUBLISH_DRACO_THRESHOLD_BYTES).toBe(defaultThreshold);
    for (const sizeBytes of [0, defaultThreshold - 1, defaultThreshold, defaultThreshold + 1]) {
      expect(resolveCompress({ channel: 'demo', sizeBytes })).toEqual({ decision: 'raw', source: 'channel-default', reason: 'channel-default-off' });
      expect(resolveCompress({ channel: 'demo', channelDefault: ACCEPTED_CHANNEL_DEFAULT, sizeBytes })).toEqual(sizeBytes < defaultThreshold
        ? { decision: 'raw', source: 'channel-default', reason: 'below-threshold' }
        : { decision: 'draco', source: 'channel-default' });
    }
  });

  it('accepts finite non-negative threshold overrides, including zero and fractional bytes', () => {
    for (const thresholdBytes of [0, 0.5, 1, THRESHOLD, THRESHOLD * 2]) {
      expect(resolveCompress({ channel: 'demo', channelDefault: ACCEPTED_CHANNEL_DEFAULT, sizeBytes: thresholdBytes, thresholdBytes }))
        .toEqual({ decision: 'draco', source: 'channel-default' });
      if (thresholdBytes > 0) {
        expect(resolveCompress({ channel: 'demo', channelDefault: ACCEPTED_CHANNEL_DEFAULT, sizeBytes: 0, thresholdBytes }))
          .toEqual({ decision: 'raw', source: 'channel-default', reason: 'below-threshold' });
      }
    }
  });

  it('rejects invalid thresholds even for a document opt-out', () => {
    for (const thresholdBytes of [-1, NaN, Infinity, -Infinity, null, '1024', true]) {
      expect(() => resolveCompress({ channel: 'demo', sizeBytes: 0, thresholdBytes: thresholdBytes as number, doc: { compress: false } }))
        .toThrow(/thresholdBytes/);
    }
  });

  it('rejects an unknown channel or invalid size instead of silently enabling compression', () => {
    expect(() => resolveCompress({ channel: 'other' as PublishChannel, sizeBytes: THRESHOLD })).toThrow(/channel/);
    for (const sizeBytes of [-1, NaN, Infinity]) expect(() => resolveCompress({ channel: 'demo', sizeBytes })).toThrow(/sizeBytes/);
  });

  it('uses every channel entry from a complete boolean override without mutating it', () => {
    const channelDefault = Object.freeze({ demo: false, hosted: false, delivery: true });
    for (const channel of ['demo', 'hosted', 'delivery'] as const) {
      expect(resolveCompress({ channel, channelDefault, sizeBytes: THRESHOLD, thresholdBytes: THRESHOLD }))
        .toEqual(channel === 'delivery' ? { decision: 'draco', source: 'channel-default' }
          : { decision: 'raw', source: 'channel-default', reason: 'channel-default-off' });
    }
    expect(channelDefault).toEqual({ demo: false, hosted: false, delivery: true });
  });

  it('rejects malformed channel defaults even when a document opts out', () => {
    for (const channelDefault of [null, false, 'auto', [], {}, { demo: true, hosted: true },
      { demo: true, hosted: true, delivery: 'off' }, { demo: true, hosted: true, delivery: false, other: true },
      Object.create({ demo: true, hosted: true, delivery: false })]) {
      expect(() => resolveCompress({ channel: 'demo', sizeBytes: 0, doc: { compress: false },
        channelDefault: channelDefault as PublishDracoChannelDefault })).toThrow(/channelDefault/);
    }
  });
});
