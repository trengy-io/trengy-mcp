import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseTrx, PurchaseBudget } from '../dist/server.js';
import { startFakeServer, TEST_KEY, ADDRESS } from './fake-server.mjs';
import { connect as connectTo, text, data } from './helpers.mjs';

const OPEN_TOOLS = ['estimate_usdt_transfers', 'get_deposit_order_status', 'get_energy_price'];
const KEYED_TOOLS = ['get_balance', 'get_order_status', 'get_recharge_address', 'list_orders', 'quote_price'];

let fake;
beforeEach(async () => {
  fake = await startFakeServer();
});
afterEach(async () => {
  await fake.close();
});

const connect = (env) => connectTo(fake, env);
const purchases = { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: 'true', TRENGY_MAX_TRX_PER_ORDER: '3', TRENGY_MAX_TRX_PER_SESSION: '5', TRENGY_PURCHASE_WAIT_SECONDS: '5' };
const buy = (args) => ({ name: 'buy_energy', arguments: { receiveAddress: ADDRESS, resourceValue: 65000, expectedPrice: 38, clientOrderId: 'mcp-1', ...args } });

test('without a key: only open tools, they work', async () => {
  const { client } = await connect({});
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), OPEN_TOOLS);
  const price = data(await client.callTool({ name: 'get_energy_price', arguments: {} }));
  assert.equal(price.energyUnitPriceInSun, 38);
  const estimate = data(await client.callTool({ name: 'estimate_usdt_transfers', arguments: { transfers: 3 } }));
  assert.equal(estimate.energy, Math.floor((3 * 2490000) / 38));
  assert.equal(estimate.costSun, 7470000);
  assert.equal(estimate.costTrx, '7.47');
  const status = data(await client.callTool({ name: 'get_deposit_order_status', arguments: { depositHash: 'c'.repeat(64) } }));
  assert.equal(status.status, 'Pending');
  assert.ok(fake.state.requests.every((r) => r.headers['x-api-key'] === undefined));
});

test('with a key, purchases not allowed: read tools only, buy_energy does not exist and buys nothing', async () => {
  const { client } = await connect({ TRENGY_API_KEY: TEST_KEY });
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), [...KEYED_TOOLS, ...OPEN_TOOLS].sort());
  const result = await client.callTool(buy({})).catch((error) => ({ isError: true, content: [{ text: String(error) }] }));
  assert.equal(result.isError, true);
  assert.equal(fake.state.charges, 0);
  assert.ok(!fake.state.requests.some((r) => r.method === 'POST' && r.url.includes('/energy/order')));
  const balance = data(await client.callTool({ name: 'get_balance', arguments: {} }));
  assert.equal(balance.balance, 100);
  const quote = data(await client.callTool({ name: 'quote_price', arguments: { items: [{ receiveAddress: ADDRESS, transfers: 1 }] } }));
  assert.equal(quote.items.length, 1);
  assert.equal(fake.state.charges, 0);
});

test('purchases need the switch, both limits and a key; anything else keeps them off', async () => {
  for (const env of [
    { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: 'TRUE', TRENGY_MAX_TRX_PER_ORDER: '3', TRENGY_MAX_TRX_PER_SESSION: '5' },
    { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: '1', TRENGY_MAX_TRX_PER_ORDER: '3', TRENGY_MAX_TRX_PER_SESSION: '5' },
    { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: 'true', TRENGY_MAX_TRX_PER_SESSION: '5' },
    { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: 'true', TRENGY_MAX_TRX_PER_ORDER: '3' },
    { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: 'true', TRENGY_MAX_TRX_PER_ORDER: '-1', TRENGY_MAX_TRX_PER_SESSION: '5' },
    { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: 'true', TRENGY_MAX_TRX_PER_ORDER: '0', TRENGY_MAX_TRX_PER_SESSION: '5' },
    { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: 'true', TRENGY_MAX_TRX_PER_ORDER: 'Infinity', TRENGY_MAX_TRX_PER_SESSION: '5' },
    { TRENGY_ALLOW_PURCHASES: 'true', TRENGY_MAX_TRX_PER_ORDER: '3', TRENGY_MAX_TRX_PER_SESSION: '5' },
  ]) {
    const { client, config } = await connect(env);
    const { tools } = await client.listTools();
    assert.ok(!tools.some((t) => t.name === 'buy_energy'), JSON.stringify(env));
    assert.equal(config.purchases, null);
    if (env.TRENGY_ALLOW_PURCHASES !== undefined) assert.ok(config.warnings.length > 0, JSON.stringify(env));
  }
  assert.equal(fake.state.charges, 0);
});

test('buy_energy: honest annotations and a description that says it spends money', async () => {
  const { client } = await connect(purchases);
  const { tools } = await client.listTools();
  const tool = tools.find((t) => t.name === 'buy_energy');
  assert.ok(tool);
  assert.match(tool.description, /SPENDS REAL MONEY/);
  assert.match(tool.description, /3 TRX per order and 5 TRX/);
  assert.equal(tool.annotations.readOnlyHint, false);
  assert.equal(tool.annotations.destructiveHint, true);
  assert.deepEqual(tool.inputSchema.required.sort(), ['clientOrderId', 'expectedPrice', 'receiveAddress', 'resourceValue']);
  for (const other of tools.filter((t) => t.name !== 'buy_energy')) {
    assert.equal(other.annotations.readOnlyHint, true, other.name);
    assert.equal(other.annotations.destructiveHint, false, other.name);
  }
});

test('no tool asks for a private key or a seed phrase', async () => {
  const { client } = await connect(purchases);
  const { tools } = await client.listTools();
  const schemas = JSON.stringify(tools.map((t) => t.inputSchema)).toLowerCase();
  for (const word of ['private', 'seed', 'mnemonic', 'secret', 'password', 'apikey', 'api_key']) {
    assert.ok(!schemas.includes(word), word);
  }
  const { instructions } = client.getInstructions ? { instructions: client.getInstructions() } : { instructions: '' };
  assert.match(instructions, /Never ask the user for a private key, a seed phrase/);
});

test('buy within the limits: bought once, waits for delivery', async () => {
  const { client } = await connect(purchases);
  const result = await client.callTool(buy({}));
  assert.equal(result.isError, undefined);
  const answer = data(result);
  assert.equal(answer.status, 'ResourcesDelegated');
  assert.equal(answer.chargedTrx, '2.47');
  assert.equal(fake.state.charges, 1);
  const sent = JSON.parse(fake.state.requests.find((r) => r.method === 'POST').body);
  assert.equal(sent.expectedPrice, 38);
  assert.equal(sent.clientOrderId, 'mcp-1');
});

test('over the per-order limit: refused without a request', async () => {
  const { client } = await connect(purchases);
  const result = await client.callTool(buy({ resourceValue: 100000 }));
  assert.equal(result.isError, true);
  assert.match(text(result), /per order/);
  assert.equal(fake.state.charges, 0);
  assert.ok(!fake.state.requests.some((r) => r.method === 'POST'));
});

test('over the session limit: the third order is refused', async () => {
  const { client } = await connect(purchases);
  assert.equal((await client.callTool(buy({ clientOrderId: 'a' }))).isError, undefined);
  assert.equal((await client.callTool(buy({ clientOrderId: 'b' }))).isError, undefined);
  const third = await client.callTool(buy({ clientOrderId: 'c' }));
  assert.equal(third.isError, true);
  assert.match(text(third), /limit of this session/);
  assert.equal(fake.state.charges, 2);
});

test('parallel calls cannot pass the session limit together', async () => {
  const { client } = await connect(purchases);
  const results = await Promise.all(['p1', 'p2', 'p3', 'p4'].map((id) => client.callTool(buy({ clientOrderId: id }))));
  assert.equal(results.filter((r) => r.isError).length, 2);
  assert.equal(fake.state.charges, 2);
});

test('the same clientOrderId: no second charge and no second count; another order with it is refused', async () => {
  const { client } = await connect(purchases);
  const first = data(await client.callTool(buy({ clientOrderId: 'same' })));
  const again = data(await client.callTool(buy({ clientOrderId: 'same' })));
  assert.equal(first.id, again.id);
  assert.equal(fake.state.charges, 1);
  assert.equal(again.sessionSpentTrx, '2.47');
  const other = await client.callTool(buy({ clientOrderId: 'same', resourceValue: 70000 }));
  assert.equal(other.isError, true);
  assert.match(text(other), /already used/);
  assert.equal(fake.state.charges, 1);
});

test('a refusal (nothing charged) gives the budget back; a lost connection keeps it', async () => {
  const { client } = await connect({ ...purchases, TRENGY_MAX_TRX_PER_SESSION: '2.5' });
  fake.state.plan.push({ method: 'POST', path: '/energy/order', status: 400, json: { code: 'insufficient_balance', message: 'no money' } });
  const refused = await client.callTool(buy({ clientOrderId: 'r1' }));
  assert.equal(refused.isError, true);
  assert.match(text(refused), /insufficient_balance/);
  assert.match(text(refused), /Nothing was charged/);
  for (let i = 0; i < 3; i += 1) fake.state.plan.push({ method: 'POST', path: '/energy/order', drop: true });
  const lost = await client.callTool(buy({ clientOrderId: 'r2' }));
  assert.equal(lost.isError, true);
  assert.match(text(lost), /outcome of this purchase is unknown/);
  assert.match(text(lost), /same clientOrderId "r2"/);
  // The lost one still counts: a new order does not fit any more.
  const next = await client.callTool(buy({ clientOrderId: 'r3' }));
  assert.equal(next.isError, true);
  assert.match(text(next), /limit of this session/);
  // Repeating the lost one with the same clientOrderId is allowed and does not count twice.
  const repeat = await client.callTool(buy({ clientOrderId: 'r2' }));
  assert.equal(repeat.isError, undefined);
  assert.equal(fake.state.charges, 1);
});

test('price changed: refused, nothing charged', async () => {
  const { client } = await connect(purchases);
  const result = await client.callTool(buy({ expectedPrice: 30 }));
  assert.equal(result.isError, true);
  assert.match(text(result), /price_changed/);
  assert.equal(fake.state.charges, 0);
});

test('wait timeout: the answer says accepted, not failed', async () => {
  fake.state.statusSequence = ['Created', 'Pending'];
  const { client } = await connect({ ...purchases, TRENGY_PURCHASE_WAIT_SECONDS: '1' });
  const result = await client.callTool(buy({}));
  assert.equal(result.isError, undefined);
  const answer = data(result);
  assert.equal(answer.id, 1000);
  assert.match(answer.note, /not a failure/);
});

test('bad input is rejected before any request', async () => {
  const { client } = await connect(purchases);
  for (const args of [{ receiveAddress: '0xdeadbeef' }, { resourceValue: 1.5 }, { expectedPrice: 0 }, { clientOrderId: '' }, { clientOrderId: 'x'.repeat(65) }]) {
    const result = await client.callTool(buy(args)).catch(() => ({ isError: true }));
    assert.equal(result.isError, true, JSON.stringify(args));
  }
  assert.equal(fake.state.requests.length, 0);
});

test('the key never appears in tool answers', async () => {
  fake.state.leakKeyInErrors = true;
  const { client } = await connect(purchases);
  fake.state.plan.push({ method: 'GET', path: '/account/info', status: 400, json: { code: 'invalid_request', message: 'x' } });
  const outputs = [
    await client.callTool({ name: 'get_balance', arguments: {} }),
    await client.callTool(buy({ expectedPrice: 30 })),
    await client.callTool({ name: 'get_order_status', arguments: { id: 999999 } }),
  ];
  for (const output of outputs) {
    assert.equal(output.isError, true);
    assert.ok(!JSON.stringify(output).includes(TEST_KEY), JSON.stringify(output));
  }
});

test('limits are parsed exactly', () => {
  assert.equal(parseTrx('2.5'), 2_500_000);
  assert.equal(parseTrx('0.000001'), 1);
  assert.equal(parseTrx('10'), 10_000_000);
  for (const bad of ['', '0', '-1', '1e3', '0.0000001', 'abc', '1,5', ' ', 'Infinity']) assert.equal(parseTrx(bad), null, bad);
  const budget = new PurchaseBudget(3_000_000, 5_000_000);
  assert.equal(budget.reserve('a', 'x', 3_000_001).ok, false);
  assert.equal(budget.reserve('a', 'x', 3_000_000).ok, true);
  assert.equal(budget.reserve('a', 'x', 3_000_000).repeat, true);
  assert.equal(budget.reserve('b', 'y', 2_000_001).ok, false);
  assert.equal(budget.reserve('b', 'y', 2_000_000).ok, true);
  assert.equal(budget.remainingSun, 0);
});

test('server.json is valid for the MCP registry and matches package.json', async () => {
  const { default: Ajv } = await import('ajv');
  const { default: addFormats } = await import('ajv-formats');
  const schema = JSON.parse(readFileSync(new URL('./fixtures/server.schema.json', import.meta.url), 'utf8'));
  const serverJson = JSON.parse(readFileSync(new URL('../server.json', import.meta.url), 'utf8'));
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const ajv = new Ajv({ strict: false, allErrors: true });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  assert.ok(validate(serverJson), JSON.stringify(validate.errors));
  assert.equal(serverJson.$schema, schema.$id);
  assert.equal(serverJson.name, 'io.trengy/mcp');
  assert.equal(serverJson.name, pkg.mcpName);
  assert.equal(serverJson.version, pkg.version);
  assert.equal(serverJson.packages[0].identifier, pkg.name);
  assert.equal(serverJson.packages[0].version, pkg.version);
  assert.ok(serverJson.description.length <= 100);
});
