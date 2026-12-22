// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { isReceiverDocument } from '../src/core/share/rv-receiver-lock';

it.each(['share', 'share-encrypted', 'share-link-key', 'share-open', 'own-url'])('accepts explicit share-boot provenance %s', shareBootSource => {
  expect(isReceiverDocument({ shareBootSource })).toBe(true);
});

it('requires both the hosted marker and a document delivered by that deployment', () => {
  expect(isReceiverDocument({ hostedDeploy: true, deliveredByDeployment: true })).toBe(true);
  expect(isReceiverDocument({ hostedDeploy: true, deliveredByDeployment: false })).toBe(false);
  expect(isReceiverDocument({ hostedDeploy: false, deliveredByDeployment: true })).toBe(false);
  expect(isReceiverDocument({ deliveredByDeployment: true })).toBe(false);
});

it.each(['customer', 'internal', 'demo', 'library'])('does not infer ownership from locally linked kind=%s', kind => {
  const localDocument = { kind, hostedDeploy: true, deliveredByDeployment: false, shareBootSource: 'local' };
  expect(isReceiverDocument(localDocument)).toBe(false);
});

it('does not turn a project deep link without hostedDeploy into a receiver', () => {
  const deepLink = { projectUrl: 'https://projects.example.test/customer/', deliveredByDeployment: true };
  expect(isReceiverDocument(deepLink)).toBe(false);
});
