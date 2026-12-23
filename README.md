# trengy-mcp

MCP server for [Trengy](https://trengy.io): TRON Energy for USDT transfers. It lets an AI assistant
(Claude, Cursor, VS Code and other MCP clients) check the Energy price, your balance and your orders,
and, only if you turn it on, buy Energy from your Trengy balance within limits you set.

<!-- mcp-name: io.trengy/mcp -->

- Runs on your computer over stdio, with your own API key. Nothing to host.
- Purchases are off by default.
- Never asks for and never accepts private keys or seed phrases.

API guide: https://trengy.io/developers

## Install

Requires Node.js 20 or newer. Add the server to your MCP client. For Claude Desktop, Cursor and most clients
the config looks like this:

```json
{
  "mcpServers": {
    "trengy": {
      "command": "npx",
      "args": ["-y", "trengy-mcp"],
      "env": {
        "TRENGY_API_KEY": "your API key"
      }
    }
  }
}
```

This file holds the key: keep it readable only by you.

Claude Code: put the server in `.mcp.json` in your project with a reference to the variable, not the key
itself (Claude Code fills in `${TRENGY_API_KEY}` from its environment when it starts the server):

```json
{
  "mcpServers": {
    "trengy": {
      "command": "npx",
      "args": ["-y", "trengy-mcp"],
      "env": {
        "TRENGY_API_KEY": "${TRENGY_API_KEY}"
      }
    }
  }
}
```

Then set the variable without typing the key into a command (so it stays out of the shell history) and
start Claude Code from that shell:

```bash
read -rs TRENGY_API_KEY && export TRENGY_API_KEY
claude
```

Without `TRENGY_API_KEY` the server still works, with the open tools only.
Create a key in your account: https://trengy.io/account/api-keys. A "read only" key is enough unless you
turn purchases on.

## Tools

| Tool | Needs a key | What it does |
|---|---|---|
| `get_energy_price` | no | Price per unit of Energy, whether sales are active, minimum and available amount |
| `estimate_usdt_transfers` | no | Energy and TRX needed for N USDT transfers |
| `get_deposit_order_status` | no | Status of a purchase made by a TRX transfer, by the transfer hash |
| `get_balance` | yes | Balance in TRX and your price per unit |
| `get_recharge_address` | yes | Your permanent top-up address |
| `get_order_status` | yes | Status of an order by its number |
| `list_orders` | yes | Order history |
| `quote_price` | yes | Price of a purchase for up to 20 addresses, without buying |
| `buy_energy` | yes, can buy | **Spends money.** Only when purchases are turned on |

All tools except `buy_energy` are marked read-only. `buy_energy` is marked destructive: it spends money
and cannot be undone.

## Purchases (off by default)

`buy_energy` exists only when all of these are set:

| Variable | Meaning |
|---|---|
| `TRENGY_API_KEY` | a key with the "read and buy" right |
| `TRENGY_ALLOW_PURCHASES=true` | turns purchases on (exactly `true`) |
| `TRENGY_MAX_TRX_PER_ORDER` | the most one order may cost, TRX, for example `5` |
| `TRENGY_MAX_TRX_PER_SESSION` | the most all orders may cost until the server restarts, TRX, for example `20` |
| `TRENGY_PURCHASE_WAIT_SECONDS` | optional: how long `buy_energy` waits for delivery, whole seconds from 0 to 600 (digits only), default 30 |

If one of them is missing or wrong, purchases stay off and the server says why on stderr.

```json
{
  "mcpServers": {
    "trengy": {
      "command": "npx",
      "args": ["-y", "trengy-mcp"],
      "env": {
        "TRENGY_API_KEY": "your API key",
        "TRENGY_ALLOW_PURCHASES": "true",
        "TRENGY_MAX_TRX_PER_ORDER": "5",
        "TRENGY_MAX_TRX_PER_SESSION": "20"
      }
    }
  }
}
```

Then you can ask, for example: "Buy 65000 Energy for TRX address T... at the current price".
The assistant reads your price with `get_balance` and calls `buy_energy` with:

- `receiveAddress`, `resourceValue` (Energy units);
- `expectedPrice`: the price per unit in SUN you agreed to. If the price changed, the order is refused and
  nothing is charged;
- `clientOrderId`: a unique order number. Repeating a call with the same `clientOrderId` returns the same
  order and never charges twice.

The server checks the cost (`resourceValue` x `expectedPrice`) against both limits before it sends anything.
Two calls with the same `clientOrderId` at the same time share one request and get the same answer.

Only a refusal that the API documents for its status, in its documented form (401; a JSON body with a code
documented for that status, so 409 `rate_limited` or a 403 HTML page do not count; a 400 validation problem
whose `errors` are lists of strings), counts as "Nothing was charged by this call", and it speaks
only about that call: if an earlier call with the same `clientOrderId` had an unknown outcome, it stays
unknown and its amount stays counted. If an attempt may have reached Trengy (a lost connection, a server
error, an answer in an unknown form), the answer says the outcome is unknown and the amount stays counted.
Otherwise `buy_energy` waits for delivery and answers with the order number and status; a final status that
comes in the purchase answer itself is reported at once. If delivery takes longer, the answer says the order
is accepted: check it with `get_order_status` and do not buy again.

Within one running server, a `clientOrderId` is one purchase:

- after it was accepted, a repeat sends nothing and returns the saved confirmation; the current status
  comes from `get_order_status`;
- after a refusal, its amount is given back, the same parameters may be sent again, other parameters are
  refused;
- while its outcome is unknown, other parameters are refused with the original ones in the answer: settle
  that purchase first (repeat it, or find it with `list_orders`);
- `idempotency_conflict` for the same parameters means Trengy holds that `clientOrderId` for another
  purchase: no order with these parameters exists under it, and the amount is given back.

The session limit counts only the orders of one running server: a restart, or a second copy of the server
with the same key, starts from zero. The 24-hour limit you set on the key at
https://trengy.io/account/api-keys is checked by Trengy and covers every program that uses the key.

### If the call times out or the outcome is unknown

MCP clients stop waiting for a tool after a while (the official MCP SDKs give up after 60 seconds by
default), and the server may still be buying. Then, or when `buy_energy` says the outcome is unknown,
call `buy_energy` again with the same `clientOrderId` and the same `receiveAddress`, `resourceValue` and
`expectedPrice`: it returns the existing order and never charges twice. Or find the order with
`list_orders`. Do not use a new `clientOrderId`: that is a new purchase.

The server keeps what it knows about purchases only while it runs. After a restart it knows nothing about
earlier calls, so before you repeat or reuse a `clientOrderId` from an earlier launch, check `list_orders`
first.

## Errors

Tool errors come back as text with the HTTP status, the API `code` (such as `insufficient_balance`,
`price_changed`, `rate_limited`) and `X-Request-Id`: give that id to support. A `buy_energy` error says
one of three things: nothing was charged; the outcome is unknown (repeat with the same `clientOrderId`
and parameters, or check `list_orders`); or the order was accepted and only the status check failed
(check it with `get_order_status`).

## Keep your key safe

- The key stays on your computer, in your MCP client config or environment. It is sent only to
  `https://trengy.io` (the address cannot be changed) in the `X-Api-Key` header, never in a URL. It is
  removed from every value in tool answers and logs, even when an answer repeats it; names of fields are
  kept as they are.
- Use a separate key for the assistant. Prefer "read only"; for purchases, set a 24-hour limit and allowed
  recipients on the key, in addition to the limits above.
- Revoke a leaked key at https://trengy.io/account/api-keys.
- This server never needs a private key, a seed phrase or a wallet password. Never give them to an assistant.

## Links

- Trengy: https://trengy.io
- API guide: https://trengy.io/developers
- Source and issues: https://github.com/trengy-io/trengy-mcp
- JavaScript client this server is built on: https://www.npmjs.com/package/trengy

## License

MIT
