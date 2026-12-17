# Security

OrbitPay Agent is a testnet demo of budget-capped autonomous agent payments on
Stellar. This document describes the security model plainly: what is checked,
where keys live, and what the demo deliberately does not protect.

## Payment verification (server and website)

A payment proof (a Stellar transaction hash) unlocks an answer only after all
of these checks pass, against live Horizon data:

- **Replay protection** — each transaction hash can be redeemed exactly once.
  A second redemption attempt returns HTTP 409. Redeemed hashes are recorded
  in a local ledger.
- **Successful transaction** — the transaction must exist on Horizon and be
  marked successful.
- **Memo binding** — the transaction's text memo must equal the invoice id.
  A payment for a different invoice cannot unlock this one.
- **Amount and destination** — the transaction must contain a native XLM
  payment of at least the invoice amount to the API server's account. Paying
  less, or paying a different address, fails verification.
- **Live invoice** — the invoice must exist and be unexpired. Invoices are
  single-use: once redeemed, the invoice is gone.

If the AI backend is unavailable after a verified payment, the API returns
HTTP 502 and the payment proof stays redeemable — the buyer retries the same
proof for free and is never charged twice for one answer.

## Budget enforcement before signing

The agent checks its owner's rules **before** signing any transaction:

- **Destination allowlist** — only known seller accounts can be paid.
- **Per-call cap** — no single call may exceed 0.50 XLM (configurable).
- **Daily budget** — total spending is capped per day (5 XLM by default).

An invoice that breaks a rule is refused and logged with its reason; no
transaction is built or sent. Amounts are compared in stroops (integers), so
there is no floating-point rounding to exploit.

## Keys and wallets

- **Website demo wallet** — the secret key is generated in your browser and
  stored only in that browser's local storage. Signing happens locally; the
  secret is never sent over the network, never placed in a URL, and never
  written to logs or error messages. It is shown only behind an explicit
  "Reveal secret key" click, and the backup download happens only on an
  explicit click. Imported keys are validated locally and never echoed back.
- **Server/CLI wallets** — account secrets live in a local `.env` file that
  is git-ignored and never committed. `npm run wallet:export` prints them
  only on explicit request, for backup.
- **Testnet only** — every wallet here is a Stellar testnet wallet. Testnet
  XLM has no real-world value. Never send real funds to a demo address and
  never reuse a testnet secret key on mainnet. A production version would
  sign through a real wallet (Freighter/Albedo-style) instead of holding keys
  in the browser or a `.env` file.

## Website hygiene

- AI answers, user input, and on-chain data (such as memos) are rendered with
  DOM text nodes, not `innerHTML`, so markup in an answer or a memo cannot
  execute as script.
- A restrictive Content-Security-Policy limits scripts to this origin (plus
  inline page scripts), images to this origin, and network calls to Horizon,
  Friendbot, and the two AI endpoints the demo uses.
- The vendored Stellar SDK is served from this repository, not a CDN.

## Server hygiene

- Paid endpoints and the dashboard API are rate-limited per IP (in-memory
  limiter, 120 requests/minute).
- JSON request bodies are capped at 64 KB; endpoint inputs are length-checked.
- Responses carry `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, and `Cross-Origin-Resource-Policy: same-origin`;
  the `X-Powered-By` header is disabled.
- Logs and error responses contain route names and status codes only — never
  secret keys, and never payment proofs beyond transaction hashes.
- Dependencies are audited with `npm audit`; known issues are reported in the
  project notes if no free fix exists.

## Known demo limitations

- Single-node demo: invoices live in memory and redemptions in a local JSON
  ledger. A production service would use a database and a payment facilitator.
- The free AI backend has per-IP quotas. The server and website retry across
  many routes with backoff, and fail honestly (502, proof redeemable) rather
  than fabricating an answer.
- The in-memory rate limiter is per-process; it is not a substitute for
  gateway-level abuse controls in production.

## Reporting an issue

Please open a GitHub issue on this repository describing the problem. Do not
include secret keys, seed phrases, or real funds in a report — this is a
testnet demo, and no report ever needs them.
