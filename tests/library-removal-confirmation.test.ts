// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { GLOBAL_LIBRARY_PROVIDER_ID } from '../src/core/library/global-library-provider';
import { LIBRARY_PROJECTS_PROVIDER_ID } from '../src/core/library/library-origin';
import { libraryRemovalNeedsConfirmation } from '../src/core/hmi/projects/library-removal-policy';

const subscription = {
  providerId: GLOBAL_LIBRARY_PROVIDER_ID, origin: 'user', inManifest: false, direct: false,
} as const;

it('skips confirmation only for the local subscription', () => {
  expect(libraryRemovalNeedsConfirmation(subscription)).toBe(false);
  expect(libraryRemovalNeedsConfirmation({ ...subscription, inManifest: true })).toBe(true);
  expect(libraryRemovalNeedsConfirmation({ ...subscription, providerId: 'other' })).toBe(true);
  expect(libraryRemovalNeedsConfirmation({ ...subscription, direct: true })).toBe(true);
  expect(libraryRemovalNeedsConfirmation({
    ...subscription, providerId: LIBRARY_PROJECTS_PROVIDER_ID, direct: true,
  })).toBe(true);
});

it.each(['config', 'urlParam', 'projectManifest', null] as const)('confirms origin %s', origin => {
  expect(libraryRemovalNeedsConfirmation({ ...subscription, origin })).toBe(true);
});
