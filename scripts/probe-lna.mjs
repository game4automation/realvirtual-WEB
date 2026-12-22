// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { createServer } from 'node:http';
import { chromium } from 'playwright';

const channelIndex = process.argv.indexOf('--channel');
const channel = channelIndex < 0 ? undefined : process.argv[channelIndex + 1];
const report = { channel: channel ?? null, chromiumVersion: null, permissions: {}, targetAddressSpace: {}, crossOriginProbe: {}, crossSiteProbe: {} };
const server = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
  response.end('<!doctype html><title>Local network diagnostics</title>');
});
const gateway = createServer((_request, response) => {
  response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify({ status: 'ok' }));
});
const stopped = createServer();
async function listen(localServer) {
  await new Promise((resolve, reject) => {
    localServer.once('error', reject);
    localServer.listen(0, '127.0.0.1', resolve);
  });
  return localServer.address().port;
}
let browser;
try {
  if (channelIndex >= 0 && (!channel || channel.startsWith('--'))) throw new Error('--channel requires a channel name');
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const gatewayPort = await listen(gateway);
  const closedPort = await listen(stopped);
  await new Promise(resolve => stopped.close(resolve));
  browser = await chromium.launch({ ...(channel ? { channel } : {}), headless: true });
  report.chromiumVersion = browser.version();
  const page = await browser.newPage();
  await page.goto(origin);
  Object.assign(report, await page.evaluate(async ({ gatewayPort, closedPort }) => {
    const permissions = {};
    for (const name of ['local-network-access', 'loopback-network', 'local-network']) {
      try {
        const result = await navigator.permissions.query({ name });
        permissions[name] = { accepted: true, state: result.state };
      } catch (error) {
        permissions[name] = { accepted: false, errorName: error.name, errorMessage: error.message };
      }
    }
    const targetAddressSpace = {};
    for (const value of ['loopback', 'local']) {
      try {
        const response = await fetch(location.origin, {
          targetAddressSpace: value, cache: 'no-store', signal: AbortSignal.timeout(5000),
        });
        // An unknown dictionary option may be ignored. Success alone does not prove support.
        targetAddressSpace[value] = { acceptedWithoutTypeError: true, outcome: 'resolved', status: response.status, type: response.type };
      } catch (error) {
        targetAddressSpace[value] = { acceptedWithoutTypeError: error.name !== 'TypeError', outcome: 'rejected',
          errorName: error.name, errorMessage: error.message };
      }
    }
    async function probeHost(host) {
      const outcomes = {};
      for (const [target, port] of [['answering', gatewayPort], ['closed', closedPort]]) {
        outcomes[target] = {};
        for (const mode of ['default', 'no-cors']) {
          const url = `http://${host}:${port}/health`;
          try {
            const response = await fetch(url, {
              ...(mode === 'no-cors' ? { mode: 'no-cors' } : {}),
              cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(5000),
            });
            outcomes[target][mode] = { url, outcome: 'resolved', type: response.type, status: response.status };
          } catch (error) {
            outcomes[target][mode] = { url, outcome: 'rejected', errorName: error.name, errorMessage: error.message };
          }
        }
      }
      return outcomes;
    }
    const crossOriginProbe = await probeHost('127.0.0.1');
    const crossSiteProbe = await probeHost('localhost');
    return { origin: location.origin, permissions, targetAddressSpace, crossOriginProbe, crossSiteProbe };
  }, { gatewayPort, closedPort }));
} catch (error) {
  report.errorName = error.name;
  report.errorMessage = error.message;
} finally {
  try { await browser?.close(); } catch (error) { report.browserCloseError = error.message; }
  for (const localServer of [server, gateway, stopped]) {
    if (localServer.listening) await new Promise(resolve => localServer.close(resolve));
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = 0;
}
