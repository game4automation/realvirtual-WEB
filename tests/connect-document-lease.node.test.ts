// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Document lease gating without a project document: a model opened by URL or file drop has nothing to
 * lease, so a HOST configuration keeps today's behaviour (stream + panel edits), while a WEB configuration
 * that belongs to some document stays inactive for it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CONNECT_LEASE_RETRY_INTERVAL_MS, LEASE_HELD_ELSEWHERE, LEASE_STOP_FAILED,
  connectLeaseSocketClosed, getConnectLease, retryConnectDocumentLease, setConnectLeaseTransport,
  configureDocumentLease, connectModelValuesAllowed, connectMutationRefusal, NO_DOCUMENT_CONFIG,
  resetConnectDocumentLease, setConnectWebDocument, transitionConnectDocument,
  type ConnectLeaseResult,
} from '../src/core/hmi/connect-document-lease';
import { installFakeGateway, type FakeGateway } from './_connect-ops-fake-gateway';

afterEach(() => {
  resetConnectDocumentLease();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('connect document lease without a project document', () => {
  it('old CONNECT (no lease support) keeps today\'s behaviour', () => {
    configureDocumentLease(false);
    expect(connectModelValuesAllowed()).toBe(true);
    expect(connectMutationRefusal()).toBeNull();
  });

  it('host configuration: values and edits stay allowed', async () => {
    configureDocumentLease(true);
    await transitionConnectDocument(null);
    expect(connectModelValuesAllowed()).toBe(true);
    expect(connectMutationRefusal()).toBeNull();
  });

  it('WEB configuration of a document: no values, edits refused', async () => {
    configureDocumentLease(true);
    setConnectWebDocument({ projectId: 'p', documentId: 'a' });
    await transitionConnectDocument(null);
    expect(connectModelValuesAllowed()).toBe(false);
    expect(connectMutationRefusal()).toBe(NO_DOCUMENT_CONFIG);
  });

  it('project-scoped CONNECT is not lease-gated', () => {
    configureDocumentLease(true, true);
    setConnectWebDocument({ projectId: 'p', documentId: 'a' });
    expect(connectModelValuesAllowed()).toBe(true);
    expect(connectMutationRefusal()).toBeNull();
  });
});

describe('connect document lease recovery', () => {
  const document = { projectId: 'p', documentId: 'b' };
  let gw: FakeGateway;

  beforeEach(() => {
    vi.useFakeTimers();
    configureDocumentLease(true);
    gw = installFakeGateway({ documentLease: true });
    gw.heldByOther = true;
    setConnectLeaseTransport(gw.leaseRequest);
  });

  it('retries at most once every interval and recovers automatically when the owner leaves', async () => {
    await transitionConnectDocument(document);
    expect(getConnectLease().error).toBe(LEASE_HELD_ELSEWHERE);
    expect(connectModelValuesAllowed()).toBe(false);
    await transitionConnectDocument(document);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(CONNECT_LEASE_RETRY_INTERVAL_MS - 1);
    expect(gw.leaseEvents).toEqual(['activate:b']);
    await vi.advanceTimersByTimeAsync(1);
    expect(gw.leaseEvents).toEqual(['activate:b', 'activate:b']);
    expect(vi.getTimerCount()).toBe(1);

    gw.heldByOther = false; // Tab A closed and the gateway freed its lease.
    await vi.advanceTimersByTimeAsync(CONNECT_LEASE_RETRY_INTERVAL_MS);
    expect(getConnectLease().leaseId).toBe(gw.leaseId);
    expect(getConnectLease().error).toBeNull();
    expect(connectModelValuesAllowed()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(CONNECT_LEASE_RETRY_INTERVAL_MS * 2);
    expect(gw.leaseEvents).toHaveLength(3);
  });

  it('clears a non-owner error on socket close and activates on reopen after the owner expires', async () => {
    await transitionConnectDocument(document);
    connectLeaseSocketClosed(gw.leaseRequest);
    expect(getConnectLease().error).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(CONNECT_LEASE_RETRY_INTERVAL_MS * 3);
    expect(gw.leaseEvents).toEqual(['activate:b']);

    gw.heldByOther = false; // The owner's zombie session timed out while B was disconnected.
    setConnectLeaseTransport(gw.leaseRequest);
    await transitionConnectDocument(getConnectLease().document);
    expect(gw.leaseEvents).toEqual(['activate:b', 'activate:b']);
    expect(connectModelValuesAllowed()).toBe(true);
  });

  it('manual Retry activates immediately and cancels the scheduled attempt', async () => {
    await transitionConnectDocument(document);
    gw.heldByOther = false;
    await retryConnectDocumentLease();
    expect(gw.leaseEvents).toEqual(['activate:b', 'activate:b']);
    expect(connectModelValuesAllowed()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([null, { projectId: 'p', documentId: 'c' }])('cancels the old retry when the desired document changes to %j', async next => {
    await transitionConnectDocument(document);
    gw.heldByOther = false;
    await transitionConnectDocument(next);
    const events = [...gw.leaseEvents];
    await vi.advanceTimersByTimeAsync(CONNECT_LEASE_RETRY_INTERVAL_MS * 2);
    expect(gw.leaseEvents).toEqual(events);
    expect(vi.getTimerCount()).toBe(0);
    if (next) expect(getConnectLease().document).toEqual(next);
  });

  it('reset cancels retries from the previous lifecycle', async () => {
    await transitionConnectDocument(document);
    resetConnectDocumentLease();
    gw.heldByOther = false;
    await vi.advanceTimersByTimeAsync(CONNECT_LEASE_RETRY_INTERVAL_MS * 2);
    expect(gw.leaseEvents).toEqual(['activate:b']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('resumes retrying when a quick document switch returns to the waiting document', async () => {
    await transitionConnectDocument(document);
    const away = transitionConnectDocument({ projectId: 'p', documentId: 'c' });
    const back = transitionConnectDocument(document);
    await Promise.all([away, back]);
    expect(vi.getTimerCount()).toBe(1);
    gw.heldByOther = false;
    await vi.advanceTimersByTimeAsync(CONNECT_LEASE_RETRY_INTERVAL_MS);
    expect(gw.leaseEvents).toEqual(['activate:b', 'activate:b']);
    expect(connectModelValuesAllowed()).toBe(true);
  });

  it('ignores a held answer from the closed socket even if the same transport has reopened', async () => {
    await transitionConnectDocument(document);
    let finish!: (result: ConnectLeaseResult) => void;
    const activateLease = vi.fn(gw.leaseRequest)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    setConnectLeaseTransport(activateLease);
    const retrying = retryConnectDocumentLease();
    await Promise.resolve();
    expect(activateLease).toHaveBeenCalledTimes(1);
    connectLeaseSocketClosed(activateLease);
    gw.heldByOther = false;
    setConnectLeaseTransport(activateLease);
    const reopened = transitionConnectDocument(document);
    finish({ type: 'lease_result', requestId: 'old', ok: false, reason: 'held-by-other' });
    await retrying;
    await reopened;
    expect(connectModelValuesAllowed()).toBe(true);
    expect(getConnectLease().error).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears activation and failed-stop errors when their socket closes', async () => {
    const failing = vi.fn().mockRejectedValue(new Error('offline'));
    setConnectLeaseTransport(failing);
    await transitionConnectDocument(document);
    expect(getConnectLease().error).toContain('could not activate');
    connectLeaseSocketClosed(failing);
    expect(getConnectLease().error).toBeNull();

    gw.heldByOther = false;
    setConnectLeaseTransport(gw.leaseRequest);
    await transitionConnectDocument(document);
    gw.teardownFailed = true;
    const next = { projectId: 'p', documentId: 'c' };
    await transitionConnectDocument(next);
    expect(getConnectLease().error).toBe(LEASE_STOP_FAILED);
    connectLeaseSocketClosed(gw.leaseRequest);
    expect(getConnectLease().error).toBeNull();
    setConnectLeaseTransport(gw.leaseRequest);
    await transitionConnectDocument(next);
    expect(getConnectLease().document).toEqual(next);
    expect(connectModelValuesAllowed()).toBe(true);
  });
});
