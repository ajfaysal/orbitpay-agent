<p align="center">
  <img src="docs/assets/logo-stacked-light.png#gh-light-mode-only" width="320" alt="OrbitPay Agent">
  <img src="docs/assets/logo-stacked-dark.png#gh-dark-mode-only" width="320" alt="OrbitPay Agent">
</p>

# OrbitPay Agent

**Budget-capped autonomous agent payments on Stellar.** OrbitPay Agent is an AI agent micropayment wallet that implements the **x402** pattern — the open HTTP-402 payment handshake for machine-to-machine payments. Paid APIs answer **HTTP 402** with a Stellar payment request; the agent checks its budget rules, pays in XLM, and retries with the transaction hash as proof — no API keys, no subscriptions, and no human approving each payment.

**Live demo:** https://ajfaysal.github.io/orbitpay-agent/ — try the real flow in your browser: create a testnet wallet, fund it with Friendbot, pay for an AI answer in XLM, and verify the payment on Horizon. The page also shows live testnet payments fetched from the network.

## Demo status

This is a **demo version**, built to prove the payment flow end-to-end:

- It runs on **Stellar testnet** with free test XLM (no real-world value) and a **free AI backend** (public endpoints with per-IP quotas).
- The full flow is real: HTTP 402 invoice → budget checks → on-chain XLM payment → Horizon verification → AI answer → verifiable receipt. Nothing is mocked on the payment side.
- What is intentionally demo-grade: single-node in-memory invoices, a local JSON redemption ledger, browser/` .env`-held testnet keys, and free-tier AI routes. See [Honest limitations](#honest-limitations) and the [Roadmap](#roadmap).

## How OrbitPay differs

Agent wallets today mostly fall into two camps:

- **Human-approval wallets** — a person must approve every payment in a browser extension or app. Safe, but the agent stops being autonomous; every API call waits for a human tap.
- **Uncapped agent wallets** — the agent can pay freely with no spend limits. Fast, but one bad invoice, loop, or prompt injection can drain the wallet before anyone notices. (Coinbase's AgentKit, for example, states in its own README risk disclosure that it does not enforce spend caps or destination allowlists.)

OrbitPay is the third option: **capped autonomy**. The agent spends by itself, but only within owner-set rules checked *before signing* — a per-call cap, a daily budget, and a destination allowlist. Rule-breaking invoices are refused and logged; no transaction is sent. Every payment leaves a public, verifiable receipt on Stellar.

## What it does

OrbitPay Agent has three parts:

1. **Paid API server** — AI endpoints (`/api/summarize`, `/api/ask`, `/api/translate`, `/api/sentiment`) gated by Stellar payments. An unpaid request gets HTTP 402 plus an invoice: an amount in XLM, the server's Stellar account, and a memo carrying the invoice id — alongside an x402-style `accepts` array (scheme, network, asset, amount, `payTo`, memo) so x402-aware clients can interoperate. A retry presenting a transaction hash (header `X-Payment-Tx`, or its x402 alias `X-PAYMENT`) is verified directly against Horizon — the transaction must be successful, its memo must name a live invoice, and it must contain a native XLM payment covering the invoice amount. Each transaction hash can be redeemed exactly once, and redemption happens only after the AI work succeeds, so a client can safely retry with the same proof if the AI backend hiccups. The AI layer retries across 20 free routes (18 OVHcloud models + 2 Pollinations models) in up to 3 rounds with backoff and per-attempt timeouts before honestly returning 502.
2. **Agent client** — holds its own Stellar testnet wallet and spends under explicit budget rules: a **per-call cap**, a **daily budget**, and a **destination allowlist**. Invoices that break a rule are refused before any payment is sent, with the reason recorded. Allowed invoices are paid automatically via the Stellar SDK, and every payment, redemption, and refusal is written to a local JSON ledger.
3. **Dashboard + website demo** — live agent/server balances from Horizon, budget status, full payment history with Stellar Expert links, and a one-click button that runs a real paid call through the agent. The public website runs the same flow in the browser: wallet creation with secret-key reveal/backup/import, a quote card (price, network fee, total, budget after the call), a visible Invoice → Paying → Verifying → Answer progress track, a receipt view, an AI route-health indicator, and a spending chart.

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
npm run wallet:export  # print agent/server testnet keys from .env for backup
```

### Wallet keys: export and import

The keys are yours. For the CLI agent/server accounts, `npm run wallet:export` prints the addresses and secret keys stored in `.env` (with a testnet warning) so you can back them up or import them into any Stellar wallet. On the website demo, the wallet panel offers **Reveal secret key** (masked until you click, testnet warning shown), **Download backup** (a JSON file with address + secret + warning), and **Import existing wallet** (paste a Stellar secret key; it is validated in your browser, never sent anywhere, and never echoed back). Testnet keys only — never reuse them on mainnet or send real funds to demo addresses. See [SECURITY.md](SECURITY.md).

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

| Endpoint | Price | Body |
| --- | --- | --- |
| `POST /api/summarize` | 0.10 XLM | `{ "text": "…" }` (max 4000 characters) |
| `POST /api/ask` | 0.05 XLM | `{ "question": "…" }` (max 1000 characters) |
| `POST /api/translate` | 0.05 XLM | `{ "text": "…", "targetLanguage": "Spanish" }` (text max 4000 characters) |
| `POST /api/sentiment` | 0.03 XLM | `{ "text": "…" }` (max 4000 characters) |

All four endpoints behave identically with respect to payment — the wallet buys arbitrary APIs through the same 402 → pay → verify rail:

- **No payment proof header** → `402` with `{ "error": "payment_required", "invoice": { "id", "amount", "asset": "XLM", "destination", "memo", "network": "stellar-testnet", "expiresAt" }, "accepts": [{ "scheme": "exact", "network": "stellar:testnet", "asset": "XLM", "amount", "payTo", "memo", "invoiceId" }] }`. The `accepts` array is the x402-style payment requirement, carried alongside the original invoice fields for compatibility.
- **With `X-Payment-Tx: <hash>`** (or the x402 alias header `X-PAYMENT: <hash>`) → the payment is verified on Horizon:
  - `200 { "result": "…", "payment": { "invoiceId", "amountXlm", "txHash", "explorerUrl" } }` on success.
  - `402 payment_not_found` — Horizon does not know the hash yet; retry shortly.
  - `402 payment_invalid` — transaction failed, wrong memo, wrong destination, or underpaid.
  - `402 unknown_invoice` / `402 invoice_expired` — memo matches no live invoice (a fresh invoice is included for the expired case).
  - `409 payment_already_redeemed` — the hash was already spent.
  - `502 ai_backend_unavailable` — payment verified but the AI backend failed; **the proof is not redeemed**, retry with the same hash.

To pay an invoice manually: send a native XLM payment of at least the invoice amount to `destination` with a text memo equal to `memo`, then retry the request with the transaction hash in `X-Payment-Tx` (or `X-PAYMENT`).

### `GET /api/status`
JSON feed for the dashboard: agent/server addresses and live balances, prices, budget status (cap, daily budget, spent/remaining today), AI route health (last successful route, attempts, last success time), and the payment history with explorer links.

### `POST /api/demo-call`
Runs one paid call through the local agent (same code path as the CLI agent) so the dashboard button exercises the real flow. Body: `{ "endpoint": "/api/summarize", "text": "…" }`, `{ "endpoint": "/api/ask", "question": "…" }`, `{ "endpoint": "/api/translate", "text": "…", "targetLanguage": "…" }`, or `{ "endpoint": "/api/sentiment", "text": "…" }`.

Paid endpoints and the dashboard API are rate-limited per IP (120 requests/minute), JSON bodies are capped at 64 KB, and responses carry standard security headers. See [SECURITY.md](SECURITY.md) for the full security model.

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
  ai.js            free AI backends: 18 OVHcloud models + 2 Pollinations models, multi-round failover with backoff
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
  wallet-export.js print agent/server testnet keys from .env for backup
public/            dashboard (vanilla HTML/CSS/JS, no build step, no external assets)
test/              node:test suites (offline flow tests + gated live testnet test)
```

Key design choices:

- **Trustless verification.** The server never trusts the client's word — it re-reads the transaction and its operations from Horizon and checks memo, destination, and amount itself.
- **Redeem-after-success.** A transaction hash is marked redeemed only after the AI response is produced, so backend failures never burn a client's payment.
- **Replay protection across restarts.** Redeemed hashes persist to `data/redemptions.json`.
- **Honest AI plumbing.** The AI layer calls free public endpoints (OVHcloud AI Endpoints anonymous access across 18 models, Pollinations across 2 models). Each call sweeps the routes with 15-second per-attempt timeouts, then retries in up to 3 rounds with backoff (4 s, then 12 s) — a rate-limited model fails over in seconds instead of stalling. If every route still fails, the API returns 502 with the reason — it never fabricates output. In a 20-call live measurement on 2026-12-17, this took user-visible AI failures from 9/20 successful (55% failure, dominated by simultaneous 429s) to 20/20 successful.

## Configuration

All settings are optional; see `.env.example`. On first run, missing testnet keys are generated and written to `.env` (mode 600).

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `3000` | API + dashboard port |
| `HORIZON_URL` | `https://horizon-testnet.stellar.org` | Horizon endpoint |
| `FRIENDBOT_URL` | `https://friendbot.stellar.org` | Testnet funding faucet |
| `PRICE_SUMMARIZE_XLM` | `0.10` | Price of `/api/summarize` |
| `PRICE_ASK_XLM` | `0.05` | Price of `/api/ask` |
| `PRICE_TRANSLATE_XLM` | `0.05` | Price of `/api/translate` |
| `PRICE_SENTIMENT_XLM` | `0.03` | Price of `/api/sentiment` |
| `PER_CALL_CAP_XLM` | `0.50` | Agent per-call spending cap |
| `DAILY_BUDGET_XLM` | `5` | Agent daily budget (UTC) |
| `INVOICE_TTL_MS` | `600000` | Invoice lifetime (10 minutes) |

## Agent network on the open agentic web

The live site is also an agentified website: it publishes a small agent network that runs in the visitor's browser and that other agent sites can discover and call.

- **Network address:** `https://ajfaysal.github.io/orbitpay-agent/orbitpay_agentic_web` — the front agent is `payer_agent`.
- **Agents:** Payer Agent (discovers, quotes, pays) → Budget Guardian (allowlist, per-call cap, daily budget) → service agents (summarise, ask, translate, sentiment) → Receipt Verifier (Horizon proof, replay guard). The same flow runs two ways: the **agent chat** on the site asks you to confirm every payment before signing, while **Autopilot** (the demo below the chat, and the CLI agent) pays unattended inside its caps.
- **Payment rules are code, not prompts.** The browser core (`docs/orbitpay-core.js`) mirrors the server's budget rules and Horizon verification: an invoice is issued only after you confirm, the payment memo carries the invoice id, and a transaction hash can be redeemed exactly once. The model orchestrates and explains; it cannot change prices, caps, or destinations, and it never sees your wallet secret.
- **Model settings.** The chat defaults to the hosted Otari router (`https://api.otari.ai/api/v1`, model `alibaba/qwen3.8-flash`). You can Connect with Otari or OpenRouter in the settings panel, or enter your own provider URL and model under Advanced settings. Your key goes only to the model router you choose — never to OrbitPay and never into a payment. Messages and the page data the agents read go to that provider, so use a key you are comfortable using from a browser and delete it when you are done. The paid service answers themselves use keyless free routes; no key is sent with them.
- **Callable side.** The site publishes `agent-manifest.json`, the generated `orbitpay_agentic_web.network.json`, `links.json`, and discovery files under `.well-known/` (nsdeploy protocol), plus a cross-site action bridge under `bridge/`, so another agent website can call the Payer Agent the same way a visitor does. This network calls no partner sites.
- **Run it locally:** serve `docs/` over HTTP (for example `python3 -m http.server 8080 --directory docs`, or the agentic-web tooling's static server) and open `http://localhost:8080/`. The agent files live in `docs/` beside `index.html`: `orbitpay_agentic_web.hocon` (network source), `site-actions.js` (page actions), `orbitpay-core.js` (payment core), `site.js` (chat mount and confirmation dialog), and `runtime/` (the bundled agent runtime, Apache-2.0). The network JSON is generated from the HOCON source with the agentic-web build tool (`build_network.mjs`); the generated files are never hand-edited.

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
- **Free AI backends have free-tier limits.** The AI layer uses anonymous public endpoints with per-IP quotas. It retries across 20 routes in up to 3 rounds with backoff, so a single rate-limited model no longer fails a call; only if every route is unavailable does the API return 502, with the payment proof remaining redeemable for a free retry. Swapping in a keyed provider is a one-file change (`server/ai.js`).
- **Demo key custody.** The website demo wallet's secret lives in browser local storage (revealable and exportable by its owner, testnet only), and the CLI keys live in a local `.env`. That is demo custody, not production custody — see [SECURITY.md](SECURITY.md).
- **Overpayment is accepted.** Verification requires a payment of *at least* the invoice amount; the agent always pays the exact amount.
- **The dashboard demo button** runs the agent server-side with the local testnet agent key — convenient for a local demo, not a pattern for production custody.

## Roadmap

Planned, not built yet:

- **Mainnet deployment** — the same 402 → pay → verify flow on Stellar mainnet with real XLM and production-grade invoice storage.
- **Real wallet connections** — Freighter/Albedo-style signing instead of a browser demo key, so owners keep keys in their own wallet.
- **x402 facilitator integration + USDC settlement** — settle through x402 facilitators (Coinbase/OpenZeppelin relayer) and accept USDC alongside XLM.
- **Soroban escrow & refunds** — hold payment in a Soroban contract until the answer is delivered, with automatic refunds on failure.
- **API marketplace** — any provider can list paid endpoints with prices; agents discover and pay them under the same budget rules.
- **Developer SDK** — a few lines to add a 402 payment gate to any API, and capped payment support to any agent.
- **Subscriptions & streaming payments** — metered and recurring agent payments beyond single calls, still bounded by owner-set budgets.
- **Multi-currency support** — price and settle in other Stellar assets and stablecoins, converted at payment time.

## Tests

```bash
npm test           # offline tests: budget rules, ledger accounting, the full
                   # 402 -> pay -> 200 flow with a mocked Horizon verifier
                   # (including underpayment, wrong destination, replay,
                   # AI-failure-retry, x402 accepts/X-PAYMENT alias, the
                   # translate/sentiment endpoints, and security headers),
                   # AI failover/retry tests with mocked routes, and the
                   # agent-network suites (manifest/HOCON conformance, quote
                   # prices equal to server prices, browser budget refusals,
                   # replay rejection, confirmation-dialog details)
npm run test:agentic  # only the agent-network suites, including the bundle
                      # tests under docs/tests/
npm run test:live  # creates fresh Friendbot-funded accounts and runs one real
                   # paid call, asserting Horizon confirms the transaction
```

## Security

See [SECURITY.md](SECURITY.md) for the security model: payment verification checks (memo binding, amount/destination, replay protection), budget enforcement before signing, key custody, rate limiting, and how to report issues.

## License

MIT — see [LICENSE](LICENSE). Built by DevFaysal.
