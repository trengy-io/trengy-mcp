# Trengy MCP server: details

Fine points that the [README](https://github.com/trengy-io/trengy-mcp/blob/main/README.md) leaves out.

## Tool annotations

- All tools except `buy_energy` are marked read-only.
- `buy_energy` is marked destructive: it spends money and cannot be undone.

## Purchase settings

- `TRENGY_ALLOW_PURCHASES` must be exactly `true`.
- `TRENGY_PURCHASE_WAIT_SECONDS` takes digits only: a whole number of seconds from 0 to 600. Default 30.
- If one of the purchase variables is missing or wrong, purchases stay off and the server says why on stderr.
- The API address is fixed to `https://trengy.io` and cannot be changed.

## What `buy_energy` takes

The assistant reads your price with `get_balance` and calls `buy_energy` with:

- `receiveAddress` and `resourceValue` (Energy units);
- `expectedPrice`: the price per unit in SUN you agreed to. If the price changed, the order is refused and
  nothing is charged;
- `clientOrderId`: a unique order number. A repeat with the same `clientOrderId` returns the same order
  and never charges twice.

The server checks the cost (`resourceValue` x `expectedPrice`) against both limits before it sends anything.
Two calls with the same `clientOrderId` at the same time share one request and get the same answer.

## What `buy_energy` answers

- After a successful purchase, `buy_energy` waits for delivery and answers with the order number and status.
- A final status that comes in the purchase answer itself is reported at once.
- If delivery takes longer, the answer says the order is accepted. Check it with `get_order_status` and do not buy again.
- If an attempt may have reached Trengy (a lost connection, a server error, an answer in an unknown form),
  the answer says the outcome is unknown, and the amount stays counted in the session limit.

### Which refusals prove that nothing was charged

Only a refusal that the API documents for its status, in its documented form, counts as
"Nothing was charged by this call":

| Status | Counts when |
|---|---|
| 401 | always, by the status |
| 400, 403, 409, 429, 503 | a JSON body with a code documented for that status |
| 400 | a validation problem whose `errors` are lists of strings |

For example, 409 `rate_limited` or a 403 HTML page do not count.

Such a refusal speaks only about that call. If an earlier call with the same `clientOrderId` had an
unknown outcome, it stays unknown and its amount stays counted.

## One `clientOrderId` is one purchase

Within one running server:

- After it was accepted, a repeat sends nothing and returns the saved confirmation. The current status
  comes from `get_order_status`.
- After a refusal, its amount is given back. The same parameters may be sent again; other parameters are refused.
- While its outcome is unknown, other parameters are refused, with the original ones in the answer.
  Settle that purchase first: repeat it, or find it with `list_orders`.
- `idempotency_conflict` for the same parameters means Trengy holds that `clientOrderId` for another
  purchase. No order with these parameters exists under it, and the amount is given back.

## Limits

- The session limit counts only the orders of one running server. A restart, or a second copy of the
  server with the same key, starts from zero.
- The 24-hour limit you set on the key at https://trengy.io/account/api-keys is checked by Trengy and
  covers every program that uses the key.

## Timeouts and restarts

- MCP clients stop waiting for a tool after a while. The official MCP SDKs give up after 60 seconds by
  default, and the server may still be buying. Repeat the call with the same `clientOrderId` and the same
  `receiveAddress`, `resourceValue` and `expectedPrice`, or find the order with `list_orders`.
- The server keeps what it knows about purchases only while it runs. After a restart it knows nothing
  about earlier calls. Before you repeat or reuse a `clientOrderId` from an earlier launch, check
  `list_orders` first.

## Errors

- Tool errors come back as text with the HTTP status, the API `code` (such as `insufficient_balance`,
  `price_changed`, `rate_limited`) and `X-Request-Id`. Give that id to support.
- A `buy_energy` error says one of three things:
  - nothing was charged;
  - the outcome is unknown: repeat with the same `clientOrderId` and parameters, or check `list_orders`;
  - the order was accepted and only the status check failed: check it with `get_order_status`.

## Key handling

- The key stays on your computer, in your MCP client config or environment.
- It is sent only to `https://trengy.io`, in the `X-Api-Key` header, never in a URL.
- It is removed from every value in tool answers and logs, even when an answer repeats it. Names of fields
  are kept as they are.
- Prefer a "read only" key. For purchases, set a 24-hour limit and allowed recipients on the key, in
  addition to the limits of the server.
