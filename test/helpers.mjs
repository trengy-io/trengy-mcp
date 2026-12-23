// Test transport of the MCP server: it is injected in code (createTrengyMcpServer(config, { fetch })),
// never through the environment. Requests still go to https://trengy.io/api/v1; the injected fetch answers
// them from the local fake server. Nothing in the tests can reach the network.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createTrengyMcpServer, configFromEnv } from '../dist/server.js';

export const API = 'https://trengy.io/api/v1';
const realFetch = globalThis.fetch;
const urlOf = (input) => String(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);

globalThis.fetch = (input, init) => {
  const url = urlOf(input);
  if (!url.startsWith('http://127.0.0.1:')) return Promise.reject(new Error(`blocked in tests: ${url}`));
  return realFetch(input, init);
};

/** A fetch that answers https://trengy.io/api/v1/... from the fake server and records every address asked. */
export function fetchTo(fakeUrl, seen = []) {
  return (input, init) => {
    const url = urlOf(input);
    seen.push(url);
    if (!url.startsWith(`${API}/`)) return Promise.reject(new Error(`not trengy.io: ${url}`));
    return realFetch(fakeUrl + url.slice(API.length), init);
  };
}

/**
 * Starts the server with settings from `env` and connects an official MCP client in memory.
 * TRENGY_TEST_LEGACY=1 is only for running these tests against 0.1.0, which read TRENGY_BASE_URL.
 */
export async function connect(fake, env, { seen = [], legacy = process.env.TRENGY_TEST_LEGACY === '1' } = {}) {
  const config = configFromEnv(legacy ? { TRENGY_BASE_URL: fake.url, ...env } : env);
  const server = createTrengyMcpServer(config, { fetch: fetchTo(fake.url, seen) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
  return { client, config, seen };
}

export const text = (result) => result.content.map((c) => c.text).join('\n');
export const data = (result) => JSON.parse(text(result));
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function until(condition, ms = 2000) {
  const end = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(5);
  }
}
