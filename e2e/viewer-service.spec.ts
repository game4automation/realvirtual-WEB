// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { test, expect } from 'playwright/test';

/**
 * plan-2335: the CONNECT viewer service end to end. It needs a CONNECT gateway of its own on Windows
 * with a browser installed, so it only runs when RV_SERVICE_E2E_CONNECT names that gateway
 * (e.g. http://127.0.0.1:5481, never the machine's working gateway). RV_SERVICE_E2E_PROJECT is the
 * project id to run (default prj_sample).
 */
const base = process.env.RV_SERVICE_E2E_CONNECT;
const project = process.env.RV_SERVICE_E2E_PROJECT ?? 'prj_sample';

interface ServiceStatus { state: string; ready: boolean; reason: string | null; pid: number | null; restarts: number; simTime: number | null }

test.describe('viewer service', () => {
  test.skip(!base, 'RV_SERVICE_E2E_CONNECT is not set');
  test.setTimeout(180_000);

  const status = async (request: import('playwright/test').APIRequestContext): Promise<ServiceStatus> =>
    (await request.get(`${base}/web/service`)).json();
  const command = (request: import('playwright/test').APIRequestContext, body: object) =>
    request.post(`${base}/web/service`, { data: body });
  const untilReady = async (request: import('playwright/test').APIRequestContext) => {
    await expect.poll(async () => (await status(request)).ready, { timeout: 90_000, intervals: [1000] }).toBe(true);
  };

  test.afterEach(async ({ request }) => { await command(request, { action: 'stop' }); });

  test('starts ready with the simulation running, resets, restarts after a browser kill and stops', async ({ request }) => {
    expect((await command(request, { action: 'start', project })).ok()).toBe(true);
    await untilReady(request);
    const first = await status(request);
    expect(first.reason).toBeNull();

    // The clock advances without any rendering.
    await expect.poll(async () => (await status(request)).simTime ?? 0, { timeout: 15_000 }).toBeGreaterThan((first.simTime ?? 0) + 1);

    // Reset sets the simulation time back.
    expect((await request.post(`${base}/web/service/sim`, { data: { action: 'reset' } })).ok()).toBe(true);
    await expect.poll(async () => (await status(request)).simTime ?? 99, { timeout: 15_000 }).toBeLessThan(5);

    // Killing the browser makes the supervisor start a new one.
    process.kill(first.pid!, 'SIGKILL');
    await expect.poll(async () => (await status(request)).restarts, { timeout: 30_000 }).toBeGreaterThan(0);
    await untilReady(request);

    await command(request, { action: 'stop' });
    await expect.poll(async () => (await status(request)).state, { timeout: 15_000 }).toBe('stopped');
  });
});
