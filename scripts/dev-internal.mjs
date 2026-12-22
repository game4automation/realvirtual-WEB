import { createServer } from 'vite';
process.env.RV_AUDIENCE = 'dev';
const server = await createServer();
await server.listen();
server.printUrls();
