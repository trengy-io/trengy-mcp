// Second independent review (REVIEW2): the MCP part of letters B, C, H and I.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeServer, TEST_KEY, ADDRESS } from './fake-server.mjs';
import { connect, text, data } from './helpers.mjs';

let fake;
beforeEach(async () => {
  fake = await startFakeServer();
});
afterEach(async () => {
  await fake.close();
});

// Each order costs 2.47 TRX; the session fits one, not two.
const env = { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: 'true', TRENGY_MAX_TRX_PER_ORDER: '3', TRENGY_MAX_TRX_PER_SESSION: '4', TRENGY_PURCHASE_WAIT_SECONDS: '0' };
const waiting = { ...env, TRENGY_PURCHASE_WAIT_SECONDS: '3' };
const buy = (clientOrderId, extra = {}) => ({ name: 'buy_energy', arguments: { receiveAddress: ADDRESS, resourceValue: 65000, expectedPrice: 38, clientOrderId, ...extra } });
const posts = () => fake.state.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/energy/order'));
const statusGets = () => fake.state.requests.filter((r) => r.method === 'GET' && r.url.includes('/energy/order/api/'));
const plan = (...steps) => fake.state.plan.push(...steps.map((s) => ({ method: 'POST', path: '/energy/order', ...s })));
const lost = () => plan({ drop: true }, { drop: true }, { drop: true });

// ---- B ----

test('B: a status of another order is never reported as the result of this purchase', async () => {
  const { client } = await connect(fake, waiting);
  fake.state.plan.push({ method: 'GET', path: /^\/energy\/order\/api\//, status: 200, json: { id: 999_999, status: 'Refunded' } });
  const result = await client.callTool(buy('b-1'));
  const answer = data(result);
  assert.equal(answer.id, 1000);
  assert.notEqual(answer.status, 'Refunded');
  assert.doesNotMatch(answer.note, /money is back/);
  assert.match(answer.note, /status check failed/);
});

test('B: a final status in the purchase confirmation is reported even when the status request fails', async () => {
  fake.state.statusSequence = ['Refunded'];
  const first = await connect(fake, env);
  assert.equal(data(await first.client.callTool(buy('b-2'))).id, 1000);
  // A new launch of the server repeats the call: Trengy replays the order, already Refunded.
  const { client } = await connect(fake, waiting);
  fake.state.plan.push({ method: 'GET', path: /^\/energy\/order\/api\//, status: 401, json: { title: 'Unauthorized' } });
  const answer = data(await client.callTool(buy('b-2')));
  assert.equal(answer.status, 'Refunded');
  assert.match(answer.note, /money is back/);
  assert.equal(statusGets().length, 0);
  assert.equal(fake.state.charges, 1);
});

// ---- C ----

test('C: 400 text/html is not "Nothing was charged": the amount stays counted', async () => {
  const { client } = await connect(fake, env);
  plan({ status: 400, text: '<html>Bad Request</html>', headers: { 'Content-Type': 'text/html' } });
  const result = await client.callTool(buy('c-1'));
  assert.equal(result.isError, true);
  assert.doesNotMatch(text(result), /Nothing was charged/);
  assert.match(text(result), /outcome of this purchase is unknown/);
  assert.equal((await client.callTool(buy('c-next'))).isError, true, 'the session limit keeps the amount');
});

test('C: a proven refusal speaks about this call and points to list_orders for earlier launches', async () => {
  const { client } = await connect(fake, env);
  plan({ status: 400, json: { code: 'insufficient_balance', message: 'x' } });
  const result = await client.callTool(buy('c-2'));
  assert.match(text(result), /Nothing was charged by this call/);
  assert.match(text(result), /before this server started.*list_orders/);
});

// ---- H ----

test('H: a repeat of an accepted id returns the saved confirmation without a second purchase request', async () => {
  const { client } = await connect(fake, env);
  assert.equal(data(await client.callTool(buy('h-1'))).id, 1000);
  const again = data(await client.callTool(buy('h-1')));
  assert.equal(again.id, 1000);
  assert.equal(again.status, 'Created');
  assert.match(again.note, /nothing was sent again/);
  assert.equal(posts().length, 1);
});

test('H: a refused id stays bound to its parameters; the amount is given back', async () => {
  const { client } = await connect(fake, env);
  plan({ status: 400, json: { code: 'insufficient_balance', message: 'x' } });
  assert.match(text(await client.callTool(buy('h-2'))), /Nothing was charged/);
  const other = await client.callTool(buy('h-2', { resourceValue: 70000 }));
  assert.equal(other.isError, true);
  assert.match(text(other), /refused purchase with other parameters/);
  assert.equal(posts().length, 1);
  // The same parameters may be sent again, and the amount was given back.
  assert.equal(data(await client.callTool(buy('h-2'))).id, 1000);
});

test('H: an unknown outcome and other parameters: the hint is to settle the original purchase', async () => {
  const { client } = await connect(fake, env);
  lost();
  assert.match(text(await client.callTool(buy('h-3'))), /outcome of this purchase is unknown/);
  const other = text(await client.callTool(buy('h-3', { resourceValue: 70000 })));
  assert.match(other, /still unknown/);
  assert.match(other, /original parameters/);
  assert.match(other, /65000/);
  assert.doesNotMatch(other, /Use a new clientOrderId for a new purchase/);
});

test('H: idempotency_conflict for the same parameters after an unknown outcome is a refusal of these parameters', async () => {
  const { client } = await connect(fake, env);
  lost();
  assert.match(text(await client.callTool(buy('h-4'))), /outcome of this purchase is unknown/);
  plan({ status: 409, json: { code: 'idempotency_conflict', message: 'x' } });
  const conflict = await client.callTool(buy('h-4'));
  assert.equal(conflict.isError, true);
  assert.match(text(conflict), /nothing was charged for them/);
  assert.equal(data(await client.callTool(buy('h-5'))).id, 1000, 'the amount was given back');
});

test('H: a rate limit after an unknown outcome keeps it unknown', async () => {
  const { client } = await connect(fake, env);
  lost();
  await client.callTool(buy('h-6'));
  const rl = { status: 429, json: { code: 'rate_limited', message: 'x' }, headers: { 'Retry-After': '0' } };
  plan(rl, rl, rl);
  assert.doesNotMatch(text(await client.callTool(buy('h-6'))), /Nothing was charged/);
  assert.equal((await client.callTool(buy('h-7'))).isError, true);
});

test('H: the session fields are read when each answer is built', async () => {
  const { client } = await connect(fake, { ...waiting, TRENGY_MAX_TRX_PER_SESSION: '6' });
  fake.state.statusSequence = ['ResourcesDelegated'];
  fake.state.plan.push({ method: 'GET', path: '/energy/order/api/1000', delayMs: 400 });
  const first = client.callTool(buy('h-8'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const second = data(await client.callTool(buy('h-9')));
  const late = data(await first);
  assert.equal(second.sessionSpentTrx, '4.94');
  assert.equal(late.sessionSpentTrx, '4.94');
  assert.equal(late.sessionLeftTrx, '1.06');
});

// ---- I ----

test('I: cleaning never changes numbers or names: the answer stays valid JSON', async () => {
  const key = '1000000000000000';
  fake.state.plan.push({ method: 'GET', path: '/account/info', status: 200, json: { balance: 1e16, energyUnitPriceInSun: 38 } });
  const { client } = await connect(fake, { TRENGY_API_KEY: key });
  const answer = data(await client.callTool({ name: 'get_balance', arguments: {} }));
  assert.equal(answer.balance, 1e16);
});
