// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import schema from '../schema/v1/rv-odt.json';
import { effectiveReceiverLock, RECEIVER_MODES } from '../src/core/share/rv-receiver-lock';

it('keeps the receiver mode set equal to the schema, with no editor', () => {
  expect(schema.$defs.SceneSettings.properties.ShareLockMode.enum).toEqual(['none', ...RECEIVER_MODES]);
  expect(RECEIVER_MODES).not.toContain('editor');
});

it('resolves deployment > link > model > demo without accepting arbitrary modes', () => {
  const input = { receiver: true, deployment: 'hmi', linkMode: 'planner', modelMode: 'commissioning', demoViewer: true,
    registered: (mode: string) => (RECEIVER_MODES as readonly string[]).includes(mode) || mode === 'editor' };
  expect(effectiveReceiverLock(input)).toEqual({ mode: 'hmi', source: 'deployment' });
  expect(effectiveReceiverLock({ ...input, deployment: 'invalid' })).toEqual({ mode: 'planner', source: 'share-link' });
  for (const linkMode of ['editor', 'none', 'unknown', '', 4, null, {}]) {
    expect(effectiveReceiverLock({ ...input, deployment: null, linkMode })).toEqual({ mode: 'commissioning', source: 'model' });
  }
  expect(effectiveReceiverLock({ receiver: true, modelMode: 'none', demoViewer: true })).toEqual({ mode: 'viewer', source: 'demo' });
  expect(effectiveReceiverLock({ ...input, deployment: 'editor', modelMode: 'editor' })).toEqual({ mode: 'editor', source: 'deployment' });
  expect(effectiveReceiverLock({ receiver: true, modelMode: 'editor' })).toBeNull();
});

it('falls through every unregistered source and never locks an author from model/link/demo settings', () => {
  expect(effectiveReceiverLock({ receiver: true, deployment: 'hmi', linkMode: 'des', modelMode: 'planner', demoViewer: true,
    registered: mode => mode === 'planner' })).toEqual({ mode: 'planner', source: 'model' });
  expect(effectiveReceiverLock({ receiver: true, modelMode: 'planner', demoViewer: true, registered: () => false })).toBeNull();
  expect(effectiveReceiverLock({ receiver: false, linkMode: 'planner', modelMode: 'commissioning', demoViewer: true })).toBeNull();
  expect(effectiveReceiverLock({ receiver: false, deployment: 'hmi' })).toEqual({ mode: 'hmi', source: 'deployment' });
});

it('resolves deployment > restricted > link/model/demo independently of document origin', () => {
  const input = { receiver: true, restricted: true, linkMode: 'planner', modelMode: 'commissioning', demoViewer: true };
  expect(effectiveReceiverLock(input)).toEqual({ mode: 'viewer', source: 'restricted' });
  expect(effectiveReceiverLock({ ...input, receiver: false })).toEqual({ mode: 'viewer', source: 'restricted' });
  expect(effectiveReceiverLock({ ...input, deployment: 'hmi' })).toEqual({ mode: 'hmi', source: 'deployment' });
});
