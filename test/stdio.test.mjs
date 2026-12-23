// Starts the real binary over stdio, as an MCP client on the user's computer would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startFakeServer, TEST_KEY, ADDRESS } from './fake-server.mjs';

const BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));

// The real binary talks only to https://trengy.io. The test transport is loaded in code before it starts
// (node --import): it answers https://trengy.io/api/v1 from the fake server and blocks every other address.
function preload(fakeUrl) {
  const code =
    'const real = globalThis.fetch; const api = "https://trengy.io/api/v1";' +
    'globalThis.fetch = (input, init) => { const url = String(input instanceof URL ? input.href : input);' +
    ' if (!url.startsWith(api + "/")) return Promise.reject(new Error("blocked: " + url));' +
    ` return real(${JSON.stringify(fakeUrl)} + url.slice(api.length), init); };`;
  return `data:text/javascript,${encodeURIComponent(code)}`;
}

async function start(env, fakeUrl) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', preload(fakeUrl), BIN],
    env: { PATH: process.env.PATH ?? '', ...env },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (chunk) => (stderr += chunk));
  const client = new Client({ name: 'stdio-test', version: '0.0.0' });
  await client.connect(transport);
  return { client, stderr: () => stderr };
}

test('stdio: purchases off by default, open tools answer, nothing on stderr leaks the key', async () => {
  const fake = await startFakeServer();
  try {
    const { client, stderr } = await start({ TRENGY_API_KEY: TEST_KEY }, fake.url);
    assert.equal(client.getServerVersion().name, 'trengy');
    const { tools } = await client.listTools();
    assert.equal(tools.length, 8);
    assert.ok(!tools.some((t) => t.name === 'buy_energy'));
    const result = await client.callTool({ name: 'get_energy_price', arguments: {} });
    assert.equal(JSON.parse(result.content[0].text).energyUnitPriceInSun, 38);
    await client.close();
    assert.match(stderr(), /purchases off/);
    assert.ok(!stderr().includes(TEST_KEY));
  } finally {
    await fake.close();
  }
});

test('stdio: with purchases on, buys once within the limits', async () => {
  const fake = await startFakeServer();
  try {
    const { client, stderr } = await start({
      TRENGY_API_KEY: TEST_KEY,
      TRENGY_ALLOW_PURCHASES: 'true',
      TRENGY_MAX_TRX_PER_ORDER: '3',
      TRENGY_MAX_TRX_PER_SESSION: '3',
    }, fake.url);
    const args = { receiveAddress: ADDRESS, resourceValue: 65000, expectedPrice: 38, clientOrderId: 'stdio-1' };
    const first = await client.callTool({ name: 'buy_energy', arguments: args });
    assert.equal(JSON.parse(first.content[0].text).status, 'ResourcesDelegated');
    const second = await client.callTool({ name: 'buy_energy', arguments: { ...args, clientOrderId: 'stdio-2' } });
    assert.equal(second.isError, true);
    assert.equal(fake.state.charges, 1);
    assert.ok(fake.state.requests.length > 0, 'the binary reached the fake server through https://trengy.io');
    await client.close();
    assert.match(stderr(), /purchases ON, up to 3 TRX per order and 3 TRX per launch/);
    assert.ok(!stderr().includes(TEST_KEY));
  } finally {
    await fake.close();
  }
});
