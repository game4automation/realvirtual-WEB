// SPDX-License-Identifier: AGPL-3.0-only

//! Shared live-site request policy for publish probes, including streamed response bodies.
export async function requestPublishProbe(baseUrl, rel, { fetchImpl = globalThis.fetch, timeoutMs = 300_000, method = 'GET' } = {}) {
  try {
    return await fetchImpl(`${String(baseUrl).replace(/\/+$/, '')}/${rel}`, {
      method, signal: AbortSignal.timeout(timeoutMs), redirect: 'follow', headers: { 'Cache-Control': 'no-cache' },
    });
  } catch (error) { return { error: error?.message ?? String(error) }; }
}

//! A bounded propagation window, shared by the demo-project and document probes.
export async function retryPublishProbe(probe, { sleep = (ms) => new Promise((done) => setTimeout(done, ms)), attempts = 5 } = {}) {
  let result;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    result = await probe();
    if (result.findings.length === 0) return result;
    if (attempt < attempts) await sleep(2000 * attempt);
  }
  return result;
}
