# Trengy MCP server

MCP server for [Trengy](https://trengy.io): rent TRON Energy for your USDT TRC-20 transfers, from an AI assistant.
It works with Claude, Cursor, VS Code and other MCP clients. API guide: https://trengy.io/developers

<!-- mcp-name: io.trengy/mcp -->

You can ask your assistant, for example:

- "What is the Energy price on Trengy now?"
- "How much Energy do I need for 10 USDT transfers?"
- "Show my Trengy balance and my last orders."

How it works:

- Runs on your computer over stdio, with your own API key. Nothing to host.
- Purchases are off by default.
- Never asks for and never accepts private keys or seed phrases.

## Install

Requires Node.js 20 or newer. Add this to your MCP client config (Claude Desktop, Cursor and most clients).
Purchases stay off:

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

- This file holds the key: keep it readable only by you.
- Create a key at https://trengy.io/account/api-keys. A "read only" key is enough.
- Without `TRENGY_API_KEY` the server still works, with the open tools only.

**Claude Code.** Put the server in `.mcp.json` in your project, with a reference to the variable, not
the key itself. Claude Code fills in `${TRENGY_API_KEY}` from its environment:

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

Then set the variable without typing the key into a command, so it stays out of the shell history.
Start Claude Code from that shell:

```bash
read -rs TRENGY_API_KEY && export TRENGY_API_KEY
claude
```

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

## Turn on purchases

`buy_energy` exists only when all of these are set:

| Variable | Meaning |
|---|---|
| `TRENGY_API_KEY` | A key with the "read and buy" right |
| `TRENGY_ALLOW_PURCHASES` | Exactly `true` |
| `TRENGY_MAX_TRX_PER_ORDER` | The most one order may cost, TRX, for example `5` |
| `TRENGY_MAX_TRX_PER_SESSION` | The most all orders may cost until the server restarts, TRX, for example `20` |
| `TRENGY_PURCHASE_WAIT_SECONDS` | Optional. How long `buy_energy` waits for delivery: 0 to 600 whole seconds, default 30 |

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

Then you can ask: "Buy 65000 Energy for TRX address T... at the current price". Rules:

- Every purchase carries `expectedPrice`, the price you agreed to. If the price changed, nothing is charged.
- Every purchase carries a unique `clientOrderId`. A repeat with the same `clientOrderId` returns the same order and never charges twice.
- The server checks the cost against both limits before it sends anything.
- The session limit counts only one running server. Also set a 24-hour limit on the key: Trengy checks it for every program.

## If the outcome is unknown

The MCP client may stop waiting, or `buy_energy` may say the outcome is unknown. Then:

- Call `buy_energy` again with the same `clientOrderId`, `receiveAddress`, `resourceValue` and `expectedPrice`. It returns the existing order and never charges twice.
- Or find the order with `list_orders`.
- Never use a new `clientOrderId`: that is a new purchase.
- After a server restart, check `list_orders` first: the server forgets earlier calls.

## Key safety

- The key stays on your computer and is sent only to `https://trengy.io`, in the `X-Api-Key` header.
- The key is removed from tool answers and logs.
- Use a separate key for the assistant: "read only", or, for purchases, with a 24-hour limit and allowed recipients.
- Revoke a leaked key at https://trengy.io/account/api-keys.
- Never give a private key, a seed phrase or a wallet password to an assistant. This server never needs them.

## Details

How purchases are counted, which refusals prove that nothing was charged, error texts and other fine points:
https://github.com/trengy-io/trengy-mcp/blob/main/docs/details.md

## Links

- Trengy: https://trengy.io
- API guide: https://trengy.io/developers
- Source and issues: https://github.com/trengy-io/trengy-mcp
- JavaScript client this server is built on: https://www.npmjs.com/package/trengy

## License

MIT
