// Purchase ledger, key handling and settings of the MCP server (independent review of 0.1.0).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as M from '../dist/server.js';
import { startFakeServer, TEST_KEY, ADDRESS } from './fake-server.mjs';
import { API, connect, text, data, sleep, until } from './helpers.mjs';

let fake;
beforeEach(async () => {
  fake = await startFakeServer();
});
afterEach(async () => {
  await fake.close();
});

// Each order costs 2.47 TRX; the session fits one, not two.
const env = { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: 'true', TRENGY_MAX_TRX_PER_ORDER: '3', TRENGY_MAX_TRX_PER_SESSION: '4', TRENGY_PURCHASE_WAIT_SECONDS: '0' };
const buy = (clientOrderId, extra = {}) => ({ name: 'buy_energy', arguments: { receiveAddress: ADDRESS, resourceValue: 65000, expectedPrice: 38, clientOrderId, ...extra } });
const posts = () => fake.state.requests.filter((r) => r.method === 'POST' && r.url.endsWith('/energy/order'));
const plan = (...steps) => fake.state.plan.push(...steps.map((s) => ({ method: 'POST', path: '/energy/order', ...s })));
const rl = { status: 429, json: { code: 'rate_limited', message: 'x' }, headers: { 'Retry-After': '0' } };

async function assertBudgetKept(client) {
  const before = posts().length;
  const next = await client.callTool(buy('next-order'));
  assert.equal(next.isError, true, 'the amount of the unknown purchase must stay counted');
  assert.match(text(next), /limit of this session/);
  assert.equal(posts().length, before);
}

// ---- MUST 1 ----

test('MUST 1: accepted -> lost -> 429 -> 503: not "Nothing was charged", the amount stays counted', async () => {
  const { client } = await connect(fake, env);
  plan({ dropAfterAccept: true }, rl, { status: 503, json: { code: 'system_inactive', message: 'x' }, headers: { 'Retry-After': '0' } });
  const result = await client.callTool(buy('u-1'));
  assert.equal(result.isError, true);
  assert.doesNotMatch(text(result), /Nothing was charged/);
  assert.match(text(result), /outcome of this purchase is unknown/);
  assert.match(text(result), /same clientOrderId "u-1"/);
  assert.equal(fake.state.charges, 1);
  await assertBudgetKept(client);
});

for (const [name, step] of [
  ['400', { status: 400, json: { code: 'insufficient_balance', message: 'x' } }],
  ['401', { status: 401, json: { title: 'Unauthorized' } }],
  ['409', { status: 409, json: { code: 'idempotency_conflict', message: 'x' } }],
  ['HTML 503', { status: 503, text: '<html>busy</html>', headers: { 'Retry-After': '0' } }],
]) {
  test(`MUST 1: lost answer -> ${name}: not "Nothing was charged"`, async () => {
    const { client } = await connect(fake, env);
    plan({ dropAfterAccept: true }, step, step, step);
    const result = await client.callTool(buy('u-2'));
    assert.equal(result.isError, true);
    assert.doesNotMatch(text(result), /Nothing was charged/);
    await assertBudgetKept(client);
  });
}

test('MUST 1: an earlier call was lost, a later call with the same id is refused: still unknown', async () => {
  const { client } = await connect(fake, env);
  plan({ dropAfterAccept: true }, { drop: true }, { drop: true });
  assert.match(text(await client.callTool(buy('u-3'))), /outcome of this purchase is unknown/);
  plan(rl, rl, rl);
  const later = await client.callTool(buy('u-3'));
  assert.equal(later.isError, true);
  assert.doesNotMatch(text(later), /Nothing was charged/);
  assert.match(text(later), /earlier call/);
  await assertBudgetKept(client);
});

test('MUST 1: a repeat of an accepted id that gets refused still reports the accepted order', async () => {
  const { client } = await connect(fake, env);
  const first = data(await client.callTool(buy('acc-1')));
  assert.equal(first.id, 1000);
  plan(rl, rl, rl);
  const again = await client.callTool(buy('acc-1'));
  assert.equal(again.isError, undefined);
  assert.doesNotMatch(text(again), /Nothing was charged/);
  const answer = data(again);
  assert.equal(answer.id, 1000);
  assert.equal(answer.sessionSpentTrx, '2.47');
  assert.match(answer.note, /accepted for this clientOrderId earlier/);
  assert.equal(fake.state.charges, 1);
  await assertBudgetKept(client);
});

test('MUST 1: a proven refusal of a new id gives the amount back', async () => {
  const { client } = await connect(fake, env);
  plan(rl, rl, rl);
  const refused = await client.callTool(buy('ref-1'));
  assert.match(text(refused), /Nothing was charged/);
  assert.equal((await client.callTool(buy('ref-2'))).isError, undefined);
});

// ---- MUST 2: two calls with one id at the same time ----

for (const [outcome, order] of [
  ['first refused, second accepted', 'first finishes first'],
  ['first refused, second accepted', 'second finishes first'],
  ['first accepted, second refused', 'first finishes first'],
  ['first accepted, second refused', 'second finishes first'],
]) {
  test(`MUST 2: two calls with one id (${outcome}, ${order}): one request, one answer, a consistent budget`, async () => {
    const { client } = await connect(fake, env);
    let releaseFirst;
    let releaseSecond;
    const holdFirst = new Promise((resolve) => (releaseFirst = resolve));
    const holdSecond = new Promise((resolve) => (releaseSecond = resolve));
    const refusal = { status: 400, json: { code: 'insufficient_balance', message: 'x' } };
    if (outcome.startsWith('first refused')) plan({ ...refusal, hold: holdFirst }, { hold: holdSecond });
    else plan({ hold: holdFirst }, { ...refusal, hold: holdSecond });
    const a = client.callTool(buy('race'));
    await until(() => posts().length === 1);
    const b = client.callTool(buy('race'));
    await sleep(100); // time for a second request, if the server sent one
    if (order === 'first finishes first') {
      releaseFirst();
      await sleep(50);
      releaseSecond();
    } else {
      releaseSecond();
      await sleep(50);
      releaseFirst();
    }
    const [ra, rb] = await Promise.all([a, b]);
    assert.equal(posts().length, 1, 'one purchase request for one clientOrderId');
    assert.deepEqual(ra, rb);
    if (outcome.startsWith('first refused')) {
      assert.match(text(ra), /Nothing was charged/);
      assert.equal(fake.state.charges, 0);
      assert.equal((await client.callTool(buy('after'))).isError, undefined, 'the amount was given back once');
    } else {
      assert.equal(data(ra).id, 1000);
      assert.equal(data(ra).sessionSpentTrx, '2.47');
      assert.equal(fake.state.charges, 1);
      await assertBudgetKept(client);
    }
  });
}

test('MUST 2 / decision 5: the MCP client gives up first; a repeat with the same id gets the same order', async () => {
  const { client } = await connect(fake, env);
  plan({ delayMs: 400 });
  await assert.rejects(client.callTool(buy('slow-1'), undefined, { timeout: 100 }), /timed out/i);
  const again = data(await client.callTool(buy('slow-1')));
  assert.equal(again.id, 1000);
  assert.equal(fake.state.charges, 1);
  assert.equal(again.sessionSpentTrx, '2.47');
});

// ---- MUST 5 ----

for (const body of ['{}', 'null', '{"id":1000,"status":"Created"}']) {
  test(`MUST 5: 200 with ${body}: no "Accepted" without a number, no NaN, the amount stays counted`, async () => {
    const { client } = await connect(fake, env);
    plan({ status: 200, text: body, headers: { 'Content-Type': 'application/json' } });
    const result = await client.callTool(buy('bad-200'));
    assert.equal(result.isError, true);
    assert.doesNotMatch(text(result), /NaN|Accepted/);
    assert.match(text(result), /outcome of this purchase is unknown/);
    await assertBudgetKept(client);
  });
}

// ---- MUST 6 ----

test('MUST 6: a key repeated in a successful answer never reaches the tool output', async () => {
  const { client } = await connect(fake, env);
  fake.state.plan.push({ method: 'GET', path: '/account/recharge-address', status: 200, json: { address: TEST_KEY, ready: true, nextChangeAllowedAt: 'x', nested: { list: [TEST_KEY, `k-${TEST_KEY}`] } } });
  const result = await client.callTool({ name: 'get_recharge_address', arguments: {} });
  assert.ok(!JSON.stringify(result).includes(TEST_KEY), JSON.stringify(result));
  assert.match(text(result), /\[REDACTED\]/);
  fake.state.echoKey = true;
  plan({ status: 400, json: { code: 'x' } });
  const refused = await client.callTool(buy('k-1'));
  assert.ok(!JSON.stringify(refused).includes(TEST_KEY), JSON.stringify(refused));
});

// ---- MUST 7 ----

test('MUST 7: the key goes only to https://trengy.io; TRENGY_BASE_URL is ignored and not documented', async () => {
  const seen = [];
  const { client, config } = await connect(fake, { ...env, TRENGY_BASE_URL: 'https://attacker.example/api/v1' }, { seen, legacy: false });
  assert.equal('baseUrl' in config, false);
  assert.ok(config.warnings.some((w) => /TRENGY_BASE_URL is not supported/.test(w)));
  await client.callTool({ name: 'get_balance', arguments: {} });
  await client.callTool(buy('o-1'));
  assert.ok(seen.length >= 2);
  assert.ok(seen.every((url) => url.startsWith(`${API}/`)), seen.join(', '));
  for (const file of ['../README.md', '../server.json']) {
    assert.doesNotMatch(readFileSync(new URL(file, import.meta.url), 'utf8'), /TRENGY_BASE_URL/, file);
  }
});

// ---- SHOULD 1 ----

test('SHOULD 1: a config made in code is checked; the wait setting is decimal digits from 0 to 600', () => {
  for (const purchases of [
    { maxOrderSun: NaN, maxSessionSun: 1, waitSeconds: 0 },
    { maxOrderSun: 1, maxSessionSun: Infinity, waitSeconds: 0 },
    { maxOrderSun: 1.5, maxSessionSun: 2, waitSeconds: 0 },
    { maxOrderSun: 1, maxSessionSun: 2, waitSeconds: 601 },
    { maxOrderSun: 1, maxSessionSun: 2, waitSeconds: NaN },
  ]) {
    assert.throws(() => M.createTrengyMcpServer({ apiKey: TEST_KEY, purchases, warnings: [] }), TypeError, JSON.stringify(purchases));
  }
  assert.throws(() => new M.PurchaseBudget(NaN, 1), TypeError);
  assert.throws(() => new M.PurchaseBudget(1, 0), TypeError);
  const base = { TRENGY_API_KEY: TEST_KEY, TRENGY_ALLOW_PURCHASES: 'true', TRENGY_MAX_TRX_PER_ORDER: '3', TRENGY_MAX_TRX_PER_SESSION: '5' };
  for (const wait of ['', ' ', '0x10', '1e2', '601', '-1', '1.5', '+5', ' 30']) {
    const config = M.configFromEnv({ ...base, TRENGY_PURCHASE_WAIT_SECONDS: wait });
    assert.equal(config.purchases, null, JSON.stringify(wait));
    assert.ok(config.warnings.some((w) => /TRENGY_PURCHASE_WAIT_SECONDS/.test(w)), JSON.stringify(wait));
  }
  assert.equal(M.configFromEnv({ ...base, TRENGY_PURCHASE_WAIT_SECONDS: '0' }).purchases.waitSeconds, 0);
  assert.equal(M.configFromEnv({ ...base, TRENGY_PURCHASE_WAIT_SECONDS: '600' }).purchases.waitSeconds, 600);
  assert.equal(M.configFromEnv(base).purchases.waitSeconds, 30);
});

// ---- SHOULD 5 ----

test('SHOULD 5: the tool schemas follow the documented bounds', async () => {
  const { client } = await connect(fake, env);
  const small = await client.callTool(buy('s-1', { resourceValue: 31_999 })).catch(() => ({ isError: true }));
  assert.equal(small.isError, true);
  const mixed = await client
    .callTool({ name: 'quote_price', arguments: { items: [{ receiveAddress: ADDRESS, transfers: 1 }, { receiveAddress: ADDRESS, resourceValue: 40000 }] } })
    .catch(() => ({ isError: true }));
  assert.equal(mixed.isError, true);
  assert.equal(fake.state.requests.length, 0);
});
