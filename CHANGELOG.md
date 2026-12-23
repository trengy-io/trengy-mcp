# Changelog

## 0.1.1 - Documentation rewritten, no code changes

- README rewritten to be shorter and easier to read; fine points moved to `docs/details.md`.

## 0.1.0 - 2026-12-23

- First release. Runs on your computer over stdio with your own API key.
- Without a key: Energy price and sales state, Energy for N USDT transfers, order status by TRX transfer hash.
- With a key: balance, top-up address, order status, order history, price of a purchase.
- `buy_energy` only with `TRENGY_ALLOW_PURCHASES=true` and both spending limits; requires `expectedPrice`
  and `clientOrderId`; a repeated `clientOrderId` never charges twice, and concurrent calls with one
  `clientOrderId` share one request.
- The amount goes back to the session limit only when every attempt of the purchase was refused; otherwise
  the answer says the outcome is unknown.
- The key is sent only to `https://trengy.io` and never appears in a tool answer.
