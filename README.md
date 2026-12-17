<p align="center">
  <img src="docs/assets/logo-full.png#gh-light-mode-only" width="320" alt="OrbitPay Agent">
  <img src="docs/assets/logo-full-dark.png#gh-dark-mode-only" width="320" alt="OrbitPay Agent">
</p>

# OrbitPay Agent

An AI agent micropayment wallet on Stellar testnet. Paid APIs answer **HTTP 402** with a Stellar payment request; the agent checks its budget rules, pays in XLM, and retries with the transaction hash as proof — no API keys, no subscriptions, no human in the loop.

**Live demo:** https://ajfaysal.github.io/orbitpay-agent/ — try the real flow in your browser: create a testnet wallet, fund it with Friendbot, pay for an AI answer in XLM, and verify the payment on Horizon. The page also shows live testnet payments fetched from the network.

## What it does

OrbitPay Agent has three parts:

1. **Paid API server** — AI endpoints (`/api/summarize`, `/api/ask`) gated by Stellar payments. An unpaid request gets HTTP 402 plus an invoice: an amount in XLM, the server's Stellar account, and a memo carrying the invoice id. A retry presenting a transaction hash is verified directly against Horizon — the transaction must be successful, its memo must name a live invoice, and it must contain a native XLM payment covering the invoice amount. Each transaction hash can be redeemed exactly once, and redemption happens only after the AI work succeeds, so a client can safely retry with the same proof if the AI backend hiccups.
2. **Agent client** — holds its own Stellar testnet wallet and spends under explicit budget rules: a **per-call cap**, a **daily budget**, and a **destination allowlist**. Invoices that break a rule are refused before any payment is sent, with the reason recorded. Allowed invoices are paid automatically via the Stellar SDK, and every payment, redemption, and refusal is written to a local JSON ledger.
3. **Dashboard** — live agent/server balances from Horizon, budget status, full payment history with Stellar Expert links, and a one-click button that runs a real paid call through the agent.

**Who it is for:** builders of autonomous agents and paid APIs who want per-call, machine-to-machine payments with hard spending limits — and anyone who wants a small, complete, runnable example of x402-style payments on Stellar.

## How a paid call works

```
Agent                                Paid API server                 Stellar testnet
  |  POST /api/summarize {text}          |                                |
  | -----------------------------------> |                                |
  |  402 { invoice: id, amount,          |                                |
  |        destination, memo=id }        |                                |
  | <----------------------------------- |                                |
  |  budget check: allowlist? cap?       |                                |
  |  daily budget?  -> refuse + log      |                                |
  |  pay amount XLM, memo = invoice id   |                                |
  | -------------------------------------------------------------->  tx     |
  |  POST /api/summarize {text}          |                                |
  |  X-Payment-Tx: <tx hash>             |                                |
  | -----------------------------------> |  verify tx on Horizon:         |
  |                                      |  successful? memo? payment?    |
  |                                      |  not redeemed before?          |
  |  200 { result, payment }             |  run AI, mark tx redeemed      |
  | <----------------------------------- |                                |
```

## Quick start

Requirements: Node.js 18 or newer and an internet connection (Stellar testnet + free AI endpoints). No API keys, no manual account setup, no cost — testnet accounts are created and funded automatically via Friendbot.

```bash
npm install
npm start
```

`npm start` creates and funds the agent and server testnet accounts if needed (keys are stored in a local `.env`), starts the server, runs a scripted end-to-end demo that prints real transaction hashes, and then serves the dashboard at **http://localhost:3000/**.

Other commands:

```bash
npm run demo       # standalone end-to-end proof: 2 paid calls, budget rejection, replay check
npm test           # offline test suite (budget rules + full payment flow, mocked Horizon)
npm run test:live  # live testnet test: fresh accounts, one real paid call, Horizon-verified
npm run setup      # create/fund accounts and print addresses + balances
```

### What you should see

The demo prints four stages and a summary. A successful run ends with lines like:

```
--- 1) Paid summarize call (0.10 XLM) ---
402 received — invoice inv_…: 0.10 XLM to G…
Paid 0.10 XLM — tx <hash>
AI summary: …

--- 3) Budget rejection (per-call cap 0.01 XLM < price 0.10 XLM) ---
Correctly refused to pay: Invoice amount 0.10 XLM exceeds the per-call cap of 0.01 XLM.

--- 4) Replay protection (reuse a redeemed tx hash) ---
Correctly rejected replay with HTTP 409 (payment_already_redeemed).

=== Demo summary ===
  All demo expectations passed.
```

Open any printed Stellar Expert link to inspect the payment: amount, destination, and the memo carrying the invoice id. The dashboard at http://localhost:3000/ shows the same payments, live balances, and budget usage.

## API reference

### `POST /api/summarize` — 0.10 XLM
Body: `{ "text": "…" }` (max 4000 characters).

### `POST /api/ask` — 0.05 XLM
Body: `{ "question": "…" }` (max 1000 characters).

Both endpoints behave identically with respect to payment:

- **No `X-Payment-Tx` header** → `402` with `{ "error": "payment_required", "invoice": { "id", "amount", "asset": "XLM", "destination", "memo", "network": "stellar-testnet", "expiresAt" } }`.
- **With `X-Payment-Tx: <hash>`** → the payment is verified on Horizon:
  - `200 { "result": "…", "payment": { "invoiceId", "amountXlm", "txHash", "explorerUrl" } }` on success.
  - `402 payment_not_found` — Horizon does not know the hash yet; retry shortly.
  - `402 payment_invalid` — transaction failed, wrong memo, wrong destination, or underpaid.
  - `402 unknown_invoice` / `402 invoice_expired` — memo matches no live invoice (a fresh invoice is included for the expired case).
  - `409 payment_already_redeemed` — the hash was already spent.
  - `502 ai_backend_unavailable` — payment verified but the AI backend failed; **the proof is not redeemed**, retry with the same hash.

To pay an invoice manually: send a native XLM payment of at least the invoice amount to `destination` with a text memo equal to `memo`, then retry the request with the transaction hash in `X-Payment-Tx`.

### `GET /api/status`
JSON feed for the dashboard: agent/server addresses and live balances, prices, budget status (cap, daily budget, spent/remaining today), and the payment history with explorer links.

### `POST /api/demo-call`
Runs one paid call through the local agent (same code path as the CLI agent) so the dashboard button exercises the real flow. Body: `{ "endpoint": "/api/summarize", "text": "…" }` or `{ "endpoint": "/api/ask", "question": "…" }`.

## Budget rules

The agent evaluates every invoice against three rules before paying (all comparisons in stroops, never floats):

1. **Allowlist** — the destination must be an allowlisted account (by default, the API server's account).
2. **Per-call cap** — the invoice amount must not exceed `PER_CALL_CAP_XLM` (default 0.50).
3. **Daily budget** — today's spend plus this invoice must not exceed `DAILY_BUDGET_XLM` (default 5, UTC day).

Refusals are written to the ledger with their reason and shown on the dashboard. The rules live in `agent/budget.js` as pure functions with unit tests.

## Architecture

```
server/
  index.js         entry point: bootstrap accounts, listen
  app.js           Express app: paid endpoints, /api/status, /api/demo-call, dashboard hosting
  payment-gate.js  invoice issuance, Horizon payment verification, redemption store
  ai.js            free AI backends (OVHcloud anonymous rotation, Pollinations fallback)
agent/
  agent.js         OrbitPayAgent: 402 -> budget check -> pay -> retry with proof
  budget.js        budget rules (pure, unit-tested)
  ledger.js        local JSON payment ledger + spend accounting
shared/
  stellar.js       Horizon helpers: Friendbot funding, payments, tx/operation lookups
  config.js        .env loading + first-run account bootstrap
scripts/
  start.js         npm start: server + scripted demo + dashboard
  demo.js          standalone end-to-end proof (exits non-zero on any failure)
  setup.js         account creation/funding report
public/            dashboard (vanilla HTML/CSS/JS, no build step, no external assets)
test/              node:test suites (offline flow tests + gated live testnet test)
```

Key design choices:

- **Trustless verification.** The server never trusts the client's word — it re-reads the transaction and its operations from Horizon and checks memo, destination, and amount itself.
- **Redeem-after-success.** A transaction hash is marked redeemed only after the AI response is produced, so backend failures never burn a client's payment.
- **Replay protection across restarts.** Redeemed hashes persist to `data/redemptions.json`.
- **Honest AI plumbing.** The AI layer calls free public endpoints (OVHcloud AI Endpoints anonymous access with model rotation, Pollinations as fallback). If every route fails, the API returns 502 with the reason — it never fabricates output.

## Configuration

All settings are optional; see `.env.example`. On first run, missing testnet keys are generated and written to `.env` (mode 600).

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | API + dashboard port |
| `HORIZON_URL` | `https://horizon-testnet.stellar.org` | Horizon endpoint |
| `FRIENDBOT_URL` | `https://friendbot.stellar.org` | Testnet funding faucet |
| `PRICE_SUMMARIZE_XLM` | `0.10` | Price of `/api/summarize` |
| `PRICE_ASK_XLM` | `0.05` | Price of `/api/ask` |
| `PER_CALL_CAP_XLM` | `0.50` | Agent per-call spending cap |
| `DAILY_BUDGET_XLM` | `5` | Agent daily budget (UTC) |
| `INVOICE_TTL_MS` | `600000` | Invoice lifetime (10 minutes) |

## Verified on testnet

The flow above was run end to end against live Stellar testnet on 2026-12-16 (UTC). Accounts:

- Agent: [`GDAILB7KCGNOJMDKJX4OIVVKKZ427WK6WDBW2AY6GXEUCLPWQMWBBVUJ`](https://stellar.expert/explorer/testnet/account/GDAILB7KCGNOJMDKJX4OIVVKKZ427WK6WDBW2AY6GXEUCLPWQMWBBVUJ)
- Server: [`GBAQSZAFUX6I3FJCF2K53VINPMN7UBKSY6VXBHVZN7XPL2ROIZVVOBWZ`](https://stellar.expert/explorer/testnet/account/GBAQSZAFUX6I3FJCF2K53VINPMN7UBKSY6VXBHVZN7XPL2ROIZVVOBWZ)

Redeemed payment transactions (each verified on Horizon: successful, memo = invoice id, native XLM payment to the server account):

| Call | Invoice | Amount | Transaction |
| --- | --- | --- | --- |
| `POST /api/summarize` | `inv_bbba6b94b51e` | 0.10 XLM | [`f29dcd44…26459a`](https://stellar.expert/explorer/testnet/tx/f29dcd447e5fe334eeaedd4aa6a0453f478d62aabfe31b958974d121b126459a) |
| `POST /api/ask` | `inv_c8b1c127f728` | 0.05 XLM | [`2cf286d5…f2a9`](https://stellar.expert/explorer/testnet/tx/2cf286d5dac42623fa7d1771f57345ecaa2aa35eebf1a78fc11a585c8592f2a9) |

The same run also demonstrated the budget gate refusing an over-cap invoice with no transaction sent, and a replayed transaction hash being rejected with HTTP 409. The server account's explorer page shows the complete payment history, including two earlier payments whose AI calls failed during a free-backend outage (the payments verified; the proofs were left unredeemed by design and the invoices later expired).

## Honest limitations

- **Testnet only.** Everything here runs on Stellar testnet; testnet XLM has no real-world value. The auto-generated keys in `.env` control testnet accounts — never reuse them on mainnet.
- **Single-node stores.** Live invoices are kept in memory (they vanish on restart; clients simply request a fresh 402), redemptions persist to a local JSON file, and the agent ledger is a local JSON file. That is right-sized for a local demo, not a distributed payment service.
- **Free AI backends have free-tier limits.** The AI layer uses anonymous public endpoints with per-IP quotas. Under heavy use they can rate-limit; the API then returns 502 and the payment proof remains redeemable for a retry. Swapping in a keyed provider is a one-file change (`server/ai.js`).
- **Overpayment is accepted.** Verification requires a payment of *at least* the invoice amount; the agent always pays the exact amount.
- **The dashboard demo button** runs the agent server-side with the local testnet agent key — convenient for a local demo, not a pattern for production custody.

## Tests

```bash
npm test           # 19 offline tests: budget rules, ledger accounting, and the full
                   # 402 -> pay -> 200 flow with a mocked Horizon verifier,
                   # including underpayment, wrong destination, replay, and
                   # AI-failure-retry cases
npm run test:live  # creates fresh Friendbot-funded accounts and runs one real
                   # paid call, asserting Horizon confirms the transaction
```

## License

MIT — see [LICENSE](LICENSE). Built by DevFaysal.
