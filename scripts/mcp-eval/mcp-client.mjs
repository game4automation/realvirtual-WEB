// Minimal Streamable-HTTP MCP client (tools/list only). No dependencies.
export async function listToolsHttp(url = 'http://127.0.0.1:5100/mcp') {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  async function rpc(body, sid) {
    const h = { ...headers }; if (sid) h['Mcp-Session-Id'] = sid;
    const r = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body) });
    const text = await r.text();
    let msg = null;
    for (const line of text.split(/\r?\n/)) if (line.startsWith('data:')) { try { msg = JSON.parse(line.slice(5).trim()); } catch {} }
    if (!msg) { try { msg = JSON.parse(text); } catch {} }
    return { sid: r.headers.get('mcp-session-id') || sid, msg };
  }
  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'rv-mcp-eval', version: '1' } } });
  const sid = init.sid;
  await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }, sid);
  const tools = []; let cursor;
  for (let i = 0; i < 20; i++) {
    const r = await rpc({ jsonrpc: '2.0', id: 2 + i, method: 'tools/list', params: cursor ? { cursor } : {} }, sid);
    tools.push(...(r.msg?.result?.tools ?? []));
    cursor = r.msg?.result?.nextCursor; if (!cursor) break;
  }
  return { serverInfo: init.msg?.result?.serverInfo, tools };
}
