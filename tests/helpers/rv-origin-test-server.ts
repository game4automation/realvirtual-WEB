// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { createServer, type Server } from 'node:http';

/** Real Response.url/redirected tokens; two ports are two distinct origins. */
export async function originTestServer(bytes: ArrayBuffer = new Uint8Array([1, 2, 3]).buffer) {
  const servers: Server[] = [];
  const requests: string[] = [];
  const bytesByPath = new Map<string, ArrayBuffer>();
  const jsonByPath = new Map<string, unknown>();
  let foreign = '';
  const start = async () => {
    const server = createServer((req, res) => {
      const path = req.url ?? '/';
      requests.push(path);
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (jsonByPath.has(path)) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(jsonByPath.get(path)));
      } else if (path.startsWith('/redirect-')) {
        res.writeHead(302, { Location: path === '/redirect-local' ? '/model.glb' : `${foreign}/model.glb` });
        res.end();
      } else if (path.endsWith('/project.json')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ schemaVersion: 2, id: 'copied-project', name: 'Origin project',
          documents: [{ id: 'model', path: 'model.glb', name: 'Model' }],
        }));
      } else if (path.endsWith('.glb')) {
        res.writeHead(200, { 'Content-Type': 'model/gltf-binary' });
        res.end(Buffer.from(bytesByPath.get(path) ?? bytes));
      } else { res.writeHead(404); res.end(); }
    });
    servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing HTTP test port');
    return `http://127.0.0.1:${address.port}`;
  };
  const page = await start();
  foreign = await start();
  return {
    page, foreign, requests,
    setBytes(next: ArrayBuffer) { bytes = next; },
    setBytesForPath(path: string, next: ArrayBuffer) { bytesByPath.set(path, next); },
    setJsonForPath(path: string, value: unknown) { jsonByPath.set(path, value); },
    async close() {
      await Promise.all(servers.map(server => new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      })));
    },
  };
}
