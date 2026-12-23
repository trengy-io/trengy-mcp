// Third review: MCP takes a purchase refusal from the SDK (status, code and form together) and keeps the reserve otherwise.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startFakeServer, TEST_KEY, ADDRESS } from './fake-server.mjs';
import { connect, text } from './helpers.mjs';

const JSON_TYPE = 'application/json';
const PROBLEM = 'application/problem+json';

const REFUSED = [
  ...['insufficient_balance', 'invalid_address', 'receiver_not_activated', 'invalid_resource_value', 'invalid_rent_duration', 'invalid_client_order_id', 'key_daily_limit', 'invalid_request']
    .map((code) => [`400 ${code}`, 400, JSON_TYPE, { code, message: 'x' }]),
  ['400 validation problem', 400, PROBLEM, { title: 'bad', errors: { resourceValue: ['too small'] } }],
  ['401 problem', 401, PROBLEM, { title: 'Unauthorized' }],
  ['403 forbidden', 403, JSON_TYPE, { code: 'forbidden', message: 'x' }],
  ['403 recipient_not_allowed', 403, JSON_TYPE, { code: 'recipient_not_allowed', message: 'x' }],
  ['409 price_changed', 409, JSON_TYPE, { code: 'price_changed', message: 'x' }],
  ['429 rate_limited', 429, JSON_TYPE, { code: 'rate_limited', message: 'x' }],
  ['503 system_inactive', 503, JSON_TYPE, { code: 'system_inactive', message: 'x' }],
  ['503 check_unavailable', 503, JSON_TYPE, { code: 'check_unavailable', message: 'x' }],
];

// The three answers of the report first; each one released the reserve before.
const UNKNOWN = [
  ['403 HTML from a gateway', 403, 'text/html', '<html>Forbidden</html>'],
  ['409 rate_limited', 409, JSON_TYPE, { code: 'rate_limited', message: 'x' }],
  ['400 application/json with errors', 400, JSON_TYPE, { errors: { upstream: 'unavailable' } }],
  ['400 problem with errors that are not string arrays', 400, PROBLEM, { errors: { upstream: 'unavailable' } }],
  ['403 insufficient_balance (a 400 code)', 403, JSON_TYPE, { code: 'insufficient_balance', message: 'x' }],
  ['429 price_changed (a 409 code)', 429, JSON_TYPE, { code: 'price_changed', message: 'x' }],
];

let fake;
beforeEach(async () => {
  fake = await startFakeServer();
});
afterEach(async () => {
  await fake.close();
});

// Each order costs 2.47 TRX; the session fits one, not two.
const env = { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: 'true', TRENGY_MAX_TRX_PER_ORDER: '3', TRENGY_MAX_TRX_PER_SESSION: '4', TRENGY_PURCHASE_WAIT_SECONDS: '0' };
// The server repeats a purchase twice after 429, 503 or a lost connection: those answers are planned for every attempt.
const ATTEMPTS = 3;
const buy = (clientOrderId) => ({ name: 'buy_energy', arguments: { receiveAddress: ADDRESS, resourceValue: 65000, expectedPrice: 38, clientOrderId } });
const answer = (status, type, body) => ({
  method: 'POST',
  path: '/energy/order',
  status,
  ...(typeof body === 'string' ? { text: body } : { json: body }),
  headers: { 'Content-Type': type, ...(status === 429 || status === 503 ? { 'Retry-After': '0' } : {}) },
  times: status === 429 || status === 503 ? ATTEMPTS : 1,
});
const push = ({ times = 1, ...step }) => {
  for (let i = 0; i < times; i += 1) fake.state.plan.push(step);
};

async function released(step) {
  const { client } = await connect(fake, env);
  push(step);
  const result = await client.callTool(buy('m3-1'));
  assert.equal(result.isError, true);
  assert.match(text(result), /Nothing was charged by this call/);
  // The reserve is free: the next purchase fits the session limit and is sent.
  const next = await client.callTool(buy('m3-2'));
  assert.notEqual(next.isError, true, text(next));
}

async function kept(step) {
  const { client } = await connect(fake, env);
  push(step);
  const result = await client.callTool(buy('m3-1'));
  assert.equal(result.isError, true);
  assert.doesNotMatch(text(result), /Nothing was charged/);
  assert.match(text(result), /outcome of this purchase is unknown/);
  // The reserve stays: a second purchase does not fit the session limit and is not sent.
  const before = fake.state.requests.length;
  const next = await client.callTool(buy('m3-2'));
  assert.equal(next.isError, true);
  assert.equal(fake.state.requests.length, before, 'nothing sent for the second purchase');
}

for (const [name, status, type, body] of REFUSED) {
  test(`C3 MCP: ${name} releases the reserve`, () => released(answer(status, type, body)));
}
for (const [name, status, type, body] of UNKNOWN) {
  test(`C3 MCP: ${name} keeps the reserve`, () => kept(answer(status, type, body)));
}
test('C3 MCP: a cut 401 releases the reserve', () =>
  released({ method: 'POST', path: '/energy/order', status: 401, json: { title: 'Unauthorized', detail: 'x'.repeat(200) }, partialBody: true }));
test('C3 MCP: a cut 403 keeps the reserve', () =>
  kept({ method: 'POST', path: '/energy/order', status: 403, json: { code: 'forbidden', message: 'x'.repeat(200) }, partialBody: true, times: ATTEMPTS }));
