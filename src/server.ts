import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  ApiError,
  ConflictError,
  OrderCheckFailedError,
  PurchaseOutcomeUnknownError,
  Trengy,
  TrengyError,
  WaitTimeoutError,
  isFinalStatus,
} from 'trengy';
import { PurchaseBudget, type Purchase } from './budget.js';
import { SUN_PER_TRX, checkConfig, formatTrx, type ServerConfig } from './config.js';

export { configFromEnv, parseTrx, parseWaitSeconds, formatTrx, checkConfig } from './config.js';
export type { ServerConfig, PurchaseConfig } from './config.js';
export { PurchaseBudget } from './budget.js';
export type { Purchase, PurchaseState } from './budget.js';

export const VERSION = '0.1.1';

const INSTRUCTIONS = [
  'Trengy sells TRON Energy for USDT (TRC-20) transfers. Prices are in SUN per unit of Energy (1 TRX = 1,000,000 SUN); balances are in TRX.',
  'Never ask the user for a private key, a seed phrase or a wallet password: this server never needs them and has no way to accept them.',
  'Read the price before every purchase, prices change. An order bought from the balance is final in ResourcesDelegated (delivered) or Refunded (money back on the balance); any other status means "not final yet".',
].join(' ');

const TRON_ADDRESS = z
  .string()
  .regex(/^T[1-9A-HJ-NP-Za-km-z]{33}$/, 'a TRON address: 34 characters starting with T')
  .describe('TRON address that receives the Energy (starts with T). It must be activated on TRON.');

const MIN_ENERGY = 32_000;

const ITEMS = z
  .array(
    z
      .object({
        receiveAddress: TRON_ADDRESS,
        resourceValue: z.number().int().min(MIN_ENERGY).optional().describe('Energy units, at least 32000; or give transfers'),
        transfers: z.number().int().min(1).max(30).optional().describe('Number of USDT transfer packages, 1 to 30; or give resourceValue'),
      })
      .refine((item) => (item.resourceValue === undefined) !== (item.transfers === undefined), {
        message: 'give exactly one of resourceValue and transfers',
      }),
  )
  .min(1)
  .max(20)
  .refine((items) => new Set(items.map((item) => item.transfers === undefined)).size === 1, {
    message: 'use transfers for every item or resourceValue for every item',
  });

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

function describeError(error: unknown): string {
  // The message has the HTTP status, the code and X-Request-Id; the client already removed the key from it.
  if (error instanceof ApiError) return `Trengy API error: ${error.message}`;
  if (error instanceof TrengyError) return error.message;
  if (error instanceof TypeError) return `Invalid input: ${error.message}`;
  return 'Unexpected error.';
}

export interface CreateServerOptions {
  /**
   * The fetch the Trengy client uses, for tests: requests still go to https://trengy.io/api/v1,
   * and a test fetch may answer them itself. The address cannot be changed.
   */
  fetch?: typeof fetch;
}

/** Builds the MCP server. Which tools exist depends on the key and on the purchase settings. */
export function createTrengyMcpServer(config: ServerConfig, options: CreateServerOptions = {}): McpServer {
  checkConfig(config);
  // The key goes only to the default address, https://trengy.io.
  const client = new Trengy({ apiKey: config.apiKey, fetch: options.fetch, timeoutMs: 20_000, maxRetries: 2 });
  const server = new McpServer({ name: 'trengy', version: VERSION }, { instructions: INSTRUCTIONS });

  // Every text a tool returns passes here: the key never leaves in an answer, even if the API repeats it.
  // Values are cleaned before serialization: names of fields and numbers stay as they are.
  const key = config.apiKey;
  const redact = (text: string) => (key ? text.split(key).join('[REDACTED]') : text);
  const clean = (value: unknown): unknown => {
    if (typeof value === 'string') return redact(value);
    if (Array.isArray(value)) return value.map(clean);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, clean(item)]));
    }
    return value;
  };
  const json = (value: unknown): CallToolResult => ({ content: [{ type: 'text', text: JSON.stringify(clean(value), null, 2) }] });
  const failure = (text: string): CallToolResult => ({ isError: true, content: [{ type: 'text', text: redact(text) }] });
  const run = async (action: () => Promise<unknown>): Promise<CallToolResult> => {
    try {
      return json(await action());
    } catch (error) {
      return failure(describeError(error));
    }
  };

  // ---- Open tools: no key ----

  server.registerTool(
    'get_energy_price',
    {
      title: 'Energy price and sales state',
      description:
        'Current price of TRON Energy (SUN per unit), whether sales are active, the smallest order and how much Energy can be bought now. Read-only, free.',
      inputSchema: {},
      annotations: { title: 'Energy price and sales state', ...READ_ONLY },
    },
    async () => run(() => client.getEnergyInfo()),
  );

  server.registerTool(
    'estimate_usdt_transfers',
    {
      title: 'Energy for N USDT transfers',
      description:
        'How much Energy and TRX are needed for N USDT transfers, by the transfer packages of /energy/info. Read-only, free, buys nothing.',
      inputSchema: {
        transfers: z.number().int().min(1).max(10_000).describe('Number of USDT transfers'),
      },
      annotations: { title: 'Energy for N USDT transfers', ...READ_ONLY },
    },
    async ({ transfers }) =>
      run(async () => {
        const info = await client.getEnergyInfo({ extended: true });
        const packages = Array.isArray(info.packages) ? (info.packages as Array<Record<string, unknown>>) : [];
        const single = packages.find((p) => p.transfers === 1);
        const amountSun = Number(single?.amountSun);
        const price = info.energyUnitPriceInSun;
        if (!Number.isSafeInteger(amountSun) || amountSun <= 0 || !Number.isSafeInteger(price) || price <= 0) {
          throw new TrengyError('The API did not return the transfer package price; try again later.');
        }
        const costSun = transfers * amountSun;
        return {
          transfers,
          energy: Math.floor(costSun / price),
          costSun,
          costTrx: formatTrx(costSun),
          energyUnitPriceInSun: price,
          isSystemActive: info.isSystemActive,
          note: 'Estimate from the current price; prices change. To buy from the balance use resourceValue = energy, or transfers in a batch.',
        };
      }),
  );

  server.registerTool(
    'get_deposit_order_status',
    {
      title: 'Order status by TRX transfer hash',
      description:
        'Status of a purchase made by a TRX transfer, by the hash (transaction id) of that transfer. A hash is public, it is not a private key: never pass a private key here. Read-only, free.',
      inputSchema: {
        depositHash: z.string().regex(/^[0-9a-fA-F]{64}$/).describe('Transaction id of the TRX transfer: 64 hexadecimal characters'),
      },
      annotations: { title: 'Order status by TRX transfer hash', ...READ_ONLY },
    },
    async ({ depositHash }) =>
      run(async () => {
        try {
          return await client.getDepositOrder(depositHash);
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) {
            return { found: false, note: 'The transfer is not seen yet. Right after sending this is normal: ask again in a few seconds.' };
          }
          throw error;
        }
      }),
  );

  if (config.apiKey === null) return server;

  // ---- Keyed read-only tools ----

  server.registerTool(
    'get_balance',
    {
      title: 'Account balance',
      description: 'Balance of your Trengy account in TRX and the price per unit of Energy for buying from the balance. Read-only.',
      inputSchema: {},
      annotations: { title: 'Account balance', ...READ_ONLY },
    },
    async () =>
      run(async () => {
        const account = await client.getAccountInfo();
        return { balance: account.balance, energyUnitPriceInSun: account.energyUnitPriceInSun };
      }),
  );

  server.registerTool(
    'get_recharge_address',
    {
      title: 'Top-up address',
      description: 'Your permanent address for topping up the Trengy balance with TRX. Read-only.',
      inputSchema: {},
      annotations: { title: 'Top-up address', ...READ_ONLY },
    },
    async () => run(() => client.getRechargeAddress()),
  );

  server.registerTool(
    'get_order_status',
    {
      title: 'Order status',
      description:
        'Status of an order bought from the balance, by its number. Final: ResourcesDelegated (delivered, delegationHash is the proof) or Refunded (money back on the balance). Read-only.',
      inputSchema: { id: z.number().int().min(1).describe('Order number from the purchase') },
      annotations: { title: 'Order status', ...READ_ONLY },
    },
    async ({ id }) => run(() => client.getOrder(id)),
  );

  server.registerTool(
    'list_orders',
    {
      title: 'Order history',
      description: 'Orders bought from the balance through the API, newest first. Read-only.',
      inputSchema: {
        page: z.number().int().min(1).optional().describe('Page, from 1'),
        limit: z.number().int().min(1).max(100).optional().describe('Orders per page, up to 100'),
      },
      annotations: { title: 'Order history', ...READ_ONLY },
    },
    async ({ page, limit }) => run(() => client.listOrders({ page, limit })),
  );

  server.registerTool(
    'quote_price',
    {
      title: 'Price of a purchase',
      description: 'Price of buying Energy for up to 20 addresses, without buying anything. Read-only.',
      inputSchema: { items: ITEMS.describe('Recipients: each with resourceValue or transfers') },
      annotations: { title: 'Price of a purchase', ...READ_ONLY },
    },
    async ({ items }) => run(() => client.quote({ items })),
  );

  // ---- Purchase: only when the owner turned it on, with limits ----

  if (config.purchases === null) return server;
  const { waitSeconds } = config.purchases;
  const budget = new PurchaseBudget(config.purchases.maxOrderSun, config.purchases.maxSessionSun);
  const limits = `Limits of this server: up to ${formatTrx(budget.maxOrderSun)} TRX per order and ${formatTrx(budget.maxSessionSun)} TRX in total until it restarts.`;
  // One request at a time per clientOrderId: a repeat that comes while it runs gets the same answer.
  const running = new Map<string, Promise<CallToolResult>>();
  const repeatHint = (clientOrderId: string) =>
    `Do not buy again with a new clientOrderId: repeat this call with the same clientOrderId "${clientOrderId}" and the same ` +
    'receiveAddress, resourceValue and expectedPrice (it never charges twice), or find the order with list_orders.';

  // The session fields are read when each answer is built, never earlier.
  const session = () => ({ sessionSpentTrx: formatTrx(budget.spentSun), sessionLeftTrx: formatTrx(budget.remainingSun) });
  const acceptedSummary = (purchase: Purchase) => ({
    id: purchase.orderId,
    clientOrderId: purchase.clientOrderId,
    chargedInSun: purchase.chargedSun,
    chargedTrx: formatTrx(purchase.chargedSun ?? 0),
    balanceTrx: purchase.balance,
    ...session(),
  });
  const finalNote = (status: string) =>
    status === 'ResourcesDelegated' ? 'Delivered: delegationHash is the proof on TronScan.' : 'Not delivered: the money is back on the balance.';

  async function buy(
    purchase: Purchase,
    request: { receiveAddress: string; resourceValue: number; expectedPrice: number; clientOrderId: string },
  ): Promise<CallToolResult> {
    const { clientOrderId } = request;
    if (purchase.state === 'accepted') {
      // Confirmed earlier in this launch: nothing is sent again; the status is read with get_order_status.
      return json({
        ...acceptedSummary(purchase),
        status: purchase.status,
        note:
          `Order ${purchase.orderId} was accepted for this clientOrderId earlier in this session; nothing was sent again. ` +
          'This is the status from that confirmation: check the current one with get_order_status.',
      });
    }
    let status: string;
    try {
      const accepted = await client.createOrder(request);
      budget.accept(purchase, accepted.id, accepted.chargedInSun, accepted.balance, accepted.status);
      status = accepted.status;
    } catch (error) {
      const refused = (error instanceof ApiError || error instanceof TypeError) && !(error instanceof PurchaseOutcomeUnknownError);
      if (!refused) budget.markUnknown(purchase);
      if (error instanceof ConflictError && error.code === 'idempotency_conflict' && budget.releaseConflict(purchase)) {
        return failure(
          `${describeError(error)} Trengy keeps clientOrderId "${clientOrderId}" for a purchase with other parameters, so no order ` +
            `with these parameters exists under it and nothing was charged for them; ${formatTrx(purchase.askedSun)} TRX no longer count ` +
            'against the session limit. If you meant that other purchase, find it with list_orders; for a new purchase use a new clientOrderId.',
        );
      }
      if (refused && budget.release(purchase)) {
        return failure(
          `${describeError(error)} Nothing was charged by this call. If a call with clientOrderId "${clientOrderId}" ` +
            'ended with an unknown outcome before this server started, that outcome is still unknown: check list_orders.',
        );
      }
      if (refused) {
        return failure(
          `${describeError(error)} This call was refused, but an earlier call with clientOrderId "${clientOrderId}" may have ` +
            `been charged, so the outcome is still unknown and ${formatTrx(purchase.costSun)} TRX stay counted against the session limit. ` +
            repeatHint(clientOrderId),
        );
      }
      return failure(
        `${describeError(error)} The outcome of this purchase is unknown: it may have been charged, so ` +
          `${formatTrx(purchase.costSun)} TRX stay counted against the session limit. ${repeatHint(clientOrderId)}`,
      );
    }

    const id = purchase.orderId as number;
    // A final status in the confirmation itself (a repeat of a finished order) is the answer: no status request is needed.
    if (isFinalStatus(status, 'api')) {
      return json({ ...acceptedSummary(purchase), status, note: `${finalNote(status)} Ask get_order_status for details.` });
    }
    if (waitSeconds === 0) {
      return json({ ...acceptedSummary(purchase), status, note: 'Accepted. Check delivery with get_order_status.' });
    }
    try {
      const order = await client.waitForOrder(id, { timeoutMs: waitSeconds * 1000, pollIntervalMs: 2000 }, clientOrderId);
      return json({ ...acceptedSummary(purchase), status: order.status, delegationHash: order.delegationHash, note: finalNote(order.status) });
    } catch (error) {
      if (error instanceof WaitTimeoutError) {
        return json({
          ...acceptedSummary(purchase),
          status: error.lastStatus ?? status,
          note: `Accepted and charged, not delivered yet after ${waitSeconds} s. This is not a failure: check it with get_order_status and do not buy again.`,
        });
      }
      return json({
        ...acceptedSummary(purchase),
        status: error instanceof OrderCheckFailedError ? error.lastStatus ?? status : status,
        note: `Accepted and charged; the status check failed (${describeError(error)}). Check it with get_order_status and do not buy again.`,
      });
    }
  }

  server.registerTool(
    'buy_energy',
    {
      title: 'Buy Energy (spends money)',
      description:
        'SPENDS REAL MONEY: buys TRON Energy from your Trengy balance for a TRON address. ' +
        'The charge is resourceValue x expectedPrice SUN (1 TRX = 1,000,000 SUN) and cannot be undone. ' +
        `${limits} ` +
        'Take expectedPrice from get_balance (energyUnitPriceInSun); if the price changed, the order is refused and nothing is charged. ' +
        'Use a new unique clientOrderId for every new purchase; repeating a call with the same clientOrderId and the same parameters never charges twice. ' +
        'If the answer says the outcome is unknown, or the call timed out, repeat it with the same clientOrderId and parameters, or check list_orders. ' +
        'This server remembers purchases only until it restarts: after a restart, check list_orders before reusing a clientOrderId. ' +
        'Before calling, confirm the address, the amount and the cost with the user.',
      inputSchema: {
        receiveAddress: TRON_ADDRESS,
        resourceValue: z.number().int().min(MIN_ENERGY).max(100_000_000).describe('Energy units to buy, at least 32000'),
        expectedPrice: z.number().int().min(1).max(1_000_000).describe('Price per unit of Energy in SUN that the user agreed to'),
        clientOrderId: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[A-Za-z0-9._:-]+$/, 'letters, digits and . _ : -')
          .describe('Your unique order number (up to 64 characters). The same number never charges twice.'),
      },
      annotations: {
        title: 'Buy Energy (spends money)',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ receiveAddress, resourceValue, expectedPrice, clientOrderId }) => {
      const fingerprint = JSON.stringify([receiveAddress, resourceValue, expectedPrice]);
      const reservation = budget.reserve(clientOrderId, fingerprint, resourceValue * expectedPrice);
      if (!reservation.ok) return failure(reservation.reason);
      const current = running.get(clientOrderId);
      if (current) return current;
      const call = buy(reservation.purchase, { receiveAddress, resourceValue, expectedPrice, clientOrderId }).finally(() =>
        running.delete(clientOrderId),
      );
      running.set(clientOrderId, call);
      return call;
    },
  );

  return server;
}

export { SUN_PER_TRX };
