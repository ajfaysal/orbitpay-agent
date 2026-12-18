// OrbitPay browser core: budget rules, invoices, Stellar testnet payment,
// Horizon receipt verification and the local redemption ledger.
//
// This module is the single source of truth for the agent network's money
// logic. The site actions in site-actions.js wrap these functions, and the
// page's own proof buttons call them directly, so the assistant and the
// visible page always follow one set of rules.
//
// The rules mirror the Node implementation:
//   - agent/budget.js        -> evaluateBudget (allowlist, per-call cap,
//                               daily budget, stroop-integer comparisons)
//   - server/payment-gate.js -> invoice issuance (memo = invoice id),
//                               Horizon verification, one redemption per
//                               transaction hash
//   - shared/stellar.js      -> toStroops / fromStroops
//
// Everything runs on Stellar testnet. Testnet XLM has no real-world value.
// The wallet secret is kept only in this browser's local storage, under the
// same keys the page's demo uses, so both share one wallet and one budget.

export const HORIZON_URL = "https://horizon-testnet.stellar.org";
export const FRIENDBOT_URL = "https://friendbot.stellar.org";
export const SERVICE_ACCOUNT = "GBAQSZAFUX6I3FJCF2K53VINPMN7UBKSY6VXBHVZN7XPL2ROIZVVOBWZ";
export const EXPLORER_TX_BASE = "https://stellar.expert/explorer/testnet/tx/";
export const EXPLORER_ACCOUNT_BASE = "https://stellar.expert/explorer/testnet/account/";
export const PER_CALL_CAP_XLM = "0.50";
export const DAILY_BUDGET_XLM = "5";
export const NETWORK_FEE_ESTIMATE_XLM = "0.00001";
export const INVOICE_TTL_MS = 10 * 60 * 1000;
export const NETWORK_NAME = "orbitpay_agentic_web";

// Paid services. Prices match the API server configuration
// (shared/config.js: summarize 0.10, ask 0.05, translate 0.05,
// sentiment 0.03 XLM). Tests compare these values against the server.
export const SERVICES = {
  summarize: {
    id: "summarize",
    label: "Summarize",
    agent: "market_summarizer",
    endpoint: "/api/summarize",
    priceXlm: "0.10",
    blurb: "Summarise a market move or any long text in a few sentences.",
  },
  ask: {
    id: "ask",
    label: "Ask",
    agent: "token_risk_checker",
    endpoint: "/api/ask",
    priceXlm: "0.05",
    blurb: "Answer a question, including a token or asset risk check.",
  },
  translate: {
    id: "translate",
    label: "Translate",
    agent: "translator",
    endpoint: "/api/translate",
    priceXlm: "0.05",
    blurb: "Translate a short update into another language.",
  },
  sentiment: {
    id: "sentiment",
    label: "Sentiment",
    agent: "sentiment_checker",
    endpoint: "/api/sentiment",
    priceXlm: "0.03",
    blurb: "Read the mood of a review, post or message.",
  },
};

export const SERVICE_IDS = Object.keys(SERVICES);

// localStorage keys. The first three are shared with the page demo.
export const LS_SECRET = "orbitpay.secret";
export const LS_SPENT = "orbitpay.spent";
export const LS_REDEEMED = "orbitpay.redeemed";
export const LS_INVOICES = "orbitpay.agentic.invoices";
export const LS_LEDGER = "orbitpay.agentic.ledger";

const STROOPS_PER_XLM = 10000000n;

/** Convert an XLM decimal string (e.g. "0.10") to stroops (bigint). */
export function toStroops(xlm) {
  const text = String(xlm).trim();
  if (!/^\d+(\.\d{1,7})?$/.test(text)) {
    throw new Error(`"${xlm}" is not a valid XLM amount.`);
  }
  const [whole, frac = ""] = text.split(".");
  const fracPadded = (frac + "0000000").slice(0, 7);
  return BigInt(whole || "0") * STROOPS_PER_XLM + BigInt(fracPadded || "0");
}

/** Convert stroops (bigint) back to a plain XLM decimal string. */
export function fromStroops(stroops) {
  const value = BigInt(stroops);
  const whole = value / STROOPS_PER_XLM;
  const frac = (value % STROOPS_PER_XLM).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

/** Add two XLM decimal strings exactly, in stroops. */
export function addXlm(a, b) {
  return fromStroops(toStroops(a) + toStroops(b));
}

/**
 * Decide whether the agent may pay an invoice. Mirrors agent/budget.js:
 * allowlist first, then the per-call cap, then the daily budget. All
 * comparisons are stroop integers, never floats.
 */
export function evaluateBudget({
  amountXlm,
  destination,
  spentTodayStroops,
  perCallCapXlm = PER_CALL_CAP_XLM,
  dailyBudgetXlm = DAILY_BUDGET_XLM,
  allowedDestinations = [SERVICE_ACCOUNT],
}) {
  let amount;
  try {
    amount = toStroops(amountXlm);
  } catch {
    return { allowed: false, reason: `Invoice amount ${amountXlm} XLM is not a valid amount.` };
  }
  if (amount <= 0n) {
    return { allowed: false, reason: `Invoice amount ${amountXlm} XLM is not positive.` };
  }
  if (!allowedDestinations.includes(destination)) {
    return { allowed: false, reason: `Destination ${destination} is not on the agent allowlist.` };
  }
  if (amount > toStroops(perCallCapXlm)) {
    return {
      allowed: false,
      reason: `Invoice amount ${amountXlm} XLM exceeds the per-call cap of ${perCallCapXlm} XLM.`,
    };
  }
  if (BigInt(spentTodayStroops) + amount > toStroops(dailyBudgetXlm)) {
    return {
      allowed: false,
      reason: `Paying ${amountXlm} XLM would exceed the daily budget of ${dailyBudgetXlm} XLM.`,
    };
  }
  return { allowed: true, reason: null };
}

/** The three budget checks as a readable list, for verdicts and dialogs. */
export function budgetChecks({ amountXlm, destination, spentTodayStroops }) {
  const spent = BigInt(spentTodayStroops);
  let amount = null;
  try {
    amount = toStroops(amountXlm);
  } catch {
    amount = null;
  }
  const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "");
  return [
    {
      id: "allowlist",
      label: "Destination on allowlist",
      pass: destination === SERVICE_ACCOUNT,
      detail:
        destination === SERVICE_ACCOUNT
          ? `Pays the OrbitPay service account ${short(SERVICE_ACCOUNT)}.`
          : `Destination ${short(destination)} is not on the agent allowlist.`,
    },
    {
      id: "per_call_cap",
      label: `Per-call cap ${PER_CALL_CAP_XLM} XLM`,
      pass: amount !== null && amount > 0n && amount <= toStroops(PER_CALL_CAP_XLM),
      detail:
        amount !== null && amount <= toStroops(PER_CALL_CAP_XLM)
          ? `Invoice is ${amountXlm} XLM — within the cap.`
          : `Invoice amount ${amountXlm} XLM exceeds the per-call cap of ${PER_CALL_CAP_XLM} XLM.`,
    },
    {
      id: "daily_budget",
      label: `Daily budget ${DAILY_BUDGET_XLM} XLM`,
      pass: amount !== null && spent + amount <= toStroops(DAILY_BUDGET_XLM),
      detail:
        amount === null
          ? "The amount could not be read."
          : `Spent today: ${fromStroops(spent)} XLM · after this call: ${fromStroops(spent + amount)} XLM.`,
    },
  ];
}

/**
 * Verify a Horizon transaction record against an invoice. Pure function:
 * the caller fetches the transaction and its operations. Mirrors
 * server/payment-gate.js verifyPaymentOnHorizon + checkProof.
 *
 * @param {object|null} tx Horizon transaction record, or null when unknown.
 * @param {Array} operations Horizon operation records for the transaction.
 * @param {object} invoice {id, amountXlm|amount, destination}
 * @returns {{ok: boolean, code: string, detail: string}}
 */
export function verifyPaymentData(tx, operations, invoice) {
  if (!tx) {
    return { ok: false, code: "payment_not_found", detail: "Horizon does not know this transaction yet." };
  }
  if (!tx.successful) {
    return { ok: false, code: "payment_invalid", detail: "Transaction was not successful on-chain." };
  }
  if (tx.memo_type !== "text" || !tx.memo) {
    return { ok: false, code: "payment_invalid", detail: "Transaction carries no text memo." };
  }
  if (tx.memo !== invoice.id) {
    return {
      ok: false,
      code: "unknown_invoice",
      detail: `Memo "${tx.memo}" does not match invoice ${invoice.id}.`,
    };
  }
  const amountXlm = invoice.amountXlm ?? invoice.amount;
  const required = toStroops(amountXlm);
  const payments = (operations || [])
    .filter((op) => op.type === "payment" && op.asset_type === "native")
    .map((op) => ({ to: op.to, amountStroops: toStroops(op.amount) }));
  if (payments.length === 0) {
    return { ok: false, code: "payment_invalid", detail: "Transaction contains no native XLM payment." };
  }
  const covering = payments.find((p) => p.to === invoice.destination && p.amountStroops >= required);
  if (!covering) {
    const wrongDestination = payments.every((p) => p.to !== invoice.destination);
    return {
      ok: false,
      code: "payment_invalid",
      detail: wrongDestination
        ? `No payment to the service account ${invoice.destination} in this transaction.`
        : `No payment of at least ${amountXlm} XLM to ${invoice.destination} in this transaction.`,
    };
  }
  return { ok: true, code: "verified", detail: "Payment verified on Horizon: successful, memo matches the invoice, amount covers the price." };
}

/** Build the service prompt. Mirrors the page demo's prompt builders. */
export function buildPromptFor(service, text, targetLanguage) {
  if (service === "summarize") {
    return "Summarize the following text in 2-3 sentences. Reply in plain text only, no markdown:\n\n" + text;
  }
  if (service === "translate") {
    return (
      "Translate the following text into " +
      (targetLanguage || "Spanish") +
      ". Reply with only the translation, in plain text, no quotes and no explanation:\n\n" +
      text
    );
  }
  if (service === "sentiment") {
    return (
      "Analyze the sentiment of the following text. Reply in plain text with: the overall sentiment " +
      "(positive, negative, or neutral), a confidence percentage, and one short sentence explaining why. No markdown:\n\n" +
      text
    );
  }
  return (
    "Answer concisely in plain text (a short paragraph or a few short lines; no markdown headings, bold, or tables). " +
    "If the question asks about the risk of a token, coin or investment, structure the answer as: overall risk level, " +
    "the main risk signals, and what to verify before trusting it. Never promise returns.\n\nQuestion: " +
    text
  );
}

/** Light markdown cleanup so answers read as clean plain text. */
export function cleanAnswer(text) {
  return String(text || "")
    .split("\n")
    .filter((line) => !/^\s*\|?[\s:|-]+\|?\s*$/.test(line) || /[a-zA-Z0-9]/.test(line.replace(/[|\s:=-]/g, "")))
    .map((line) => {
      let t = line
        .replace(/^#{1,6}\s+/, "")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/\*([^*]+)\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1");
      if (/^\s*\|/.test(t)) {
        t = t.replace(/^\s*\|\s*/, "").replace(/\s*\|\s*$/, "").replace(/\s*\|\s*/g, " · ");
      }
      return t;
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function defaultRandomInvoiceId() {
  const bytes = new Uint8Array(6);
  globalThis.crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `inv_${hex}`;
}

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function browserStorage() {
  try {
    if (globalThis.localStorage) return globalThis.localStorage;
  } catch {
    /* storage unavailable */
  }
  return memoryStorage();
}

/**
 * Create the OrbitPay core with injectable dependencies (tests pass fakes).
 *
 * @param {object} [deps]
 * @param {object} [deps.storage] localStorage-like store.
 * @param {Function} [deps.fetchImpl] fetch implementation.
 * @param {object} [deps.sdk] Stellar SDK (browser global by default).
 * @param {Function} [deps.now] clock returning epoch ms.
 * @param {Function} [deps.randomInvoiceId] invoice id factory.
 * @param {Function} [deps.aiAnswer] async (service, text, targetLanguage) => {text, source}.
 * @param {Function} [deps.sleep] delay helper.
 */
export function createCore(deps = {}) {
  const storage = deps.storage || browserStorage();
  const fetchImpl = deps.fetchImpl || ((...args) => globalThis.fetch(...args));
  const now = deps.now || (() => Date.now());
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const randomInvoiceId = deps.randomInvoiceId || defaultRandomInvoiceId;
  const listeners = new Set();

  function sdk() {
    const s = deps.sdk || globalThis.StellarSdk;
    if (!s) throw new Error("The Stellar SDK did not load in this browser.");
    return s;
  }

  function emit(type, detail = {}) {
    const event = { type, at: new Date(now()).toISOString(), ...detail };
    for (const fn of listeners) {
      try {
        fn(event);
      } catch {
        /* a listener must never break a payment */
      }
    }
    if (typeof globalThis.dispatchEvent === "function" && typeof globalThis.CustomEvent === "function") {
      try {
        globalThis.dispatchEvent(new globalThis.CustomEvent("orbitpay:agent-event", { detail: event }));
      } catch {
        /* non-browser environment */
      }
    }
    return event;
  }

  function onEvent(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  /* ---------- storage helpers ---------- */

  function readJson(key, fallback) {
    try {
      const raw = storage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function todayKey() {
    return new Date(now()).toISOString().slice(0, 10);
  }

  function spentTodayStroops() {
    const raw = readJson(LS_SPENT, {});
    if (raw.date !== todayKey()) return 0n;
    try {
      return BigInt(raw.stroops || "0");
    } catch {
      return 0n;
    }
  }

  function addSpent(stroops) {
    const next = spentTodayStroops() + BigInt(stroops);
    storage.setItem(LS_SPENT, JSON.stringify({ date: todayKey(), stroops: next.toString() }));
    return next;
  }

  function redeemedSet() {
    return new Set(readJson(LS_REDEEMED, []));
  }

  function markRedeemed(txHash) {
    const set = redeemedSet();
    set.add(txHash);
    storage.setItem(LS_REDEEMED, JSON.stringify(Array.from(set)));
  }

  function loadInvoices() {
    return readJson(LS_INVOICES, {});
  }

  function saveInvoice(invoice) {
    const all = loadInvoices();
    all[invoice.id] = invoice;
    storage.setItem(LS_INVOICES, JSON.stringify(all));
  }

  function getInvoice(invoiceId) {
    return loadInvoices()[invoiceId] || null;
  }

  function loadLedger() {
    return readJson(LS_LEDGER, []);
  }

  function appendLedger(entry) {
    const entries = loadLedger();
    entries.push(entry);
    storage.setItem(LS_LEDGER, JSON.stringify(entries.slice(-50)));
  }

  function budgetSummary() {
    const spent = spentTodayStroops();
    const daily = toStroops(DAILY_BUDGET_XLM);
    const remaining = daily - spent > 0n ? daily - spent : 0n;
    return {
      perCallCapXlm: PER_CALL_CAP_XLM,
      dailyBudgetXlm: DAILY_BUDGET_XLM,
      spentTodayXlm: fromStroops(spent),
      remainingTodayXlm: fromStroops(remaining),
      spentTodayStroops: spent.toString(),
    };
  }

  /* ---------- wallet ---------- */

  function readKeypair() {
    const secret = storage.getItem(LS_SECRET);
    if (!secret) return null;
    try {
      return sdk().Keypair.fromSecret(secret);
    } catch {
      return null;
    }
  }

  function walletAddress() {
    const kp = readKeypair();
    return kp ? kp.publicKey() : null;
  }

  function ensureWallet() {
    const existing = readKeypair();
    if (existing) return { keypair: existing, created: false };
    const kp = sdk().Keypair.random();
    storage.setItem(LS_SECRET, kp.secret());
    emit("wallet.created", { address: kp.publicKey() });
    notifyWalletChanged();
    return { keypair: kp, created: true };
  }

  function notifyWalletChanged() {
    if (typeof globalThis.dispatchEvent === "function" && typeof globalThis.CustomEvent === "function") {
      try {
        globalThis.dispatchEvent(new globalThis.CustomEvent("orbitpay:wallet-changed"));
      } catch {
        /* non-browser environment */
      }
    }
  }

  async function fetchBalance(publicKey) {
    const res = await fetchWithTimeout(
      `${HORIZON_URL}/accounts/${publicKey}`,
      { headers: { Accept: "application/json" } },
      8000,
    );
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Horizon HTTP ${res.status}`);
    const data = await res.json();
    const native = (data.balances || []).find((b) => b.asset_type === "native");
    return native ? native.balance : "0";
  }

  async function fundWallet(publicKey) {
    let attempt = 0;
    for (;;) {
      attempt += 1;
      try {
        const res = await fetchImpl(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(publicKey)}`);
        if (res.ok) break;
        const body = await res.text().catch(() => "");
        if (body.includes("already") || body.includes("op_already_exists")) break;
        throw new Error(`Friendbot HTTP ${res.status}`);
      } catch (err) {
        if (attempt >= 4) throw err;
        await sleep(1500 * attempt);
      }
    }
    for (let poll = 0; poll < 15; poll += 1) {
      const balance = await fetchBalance(publicKey).catch(() => null);
      if (balance !== null && Number(balance) > 0) {
        emit("wallet.funded", { address: publicKey, balanceXlm: balance });
        notifyWalletChanged();
        return balance;
      }
      await sleep(2000);
    }
    throw new Error("Friendbot funding is taking a while. Try again in a few seconds.");
  }

  async function ensureFundedWallet() {
    const { keypair, created } = ensureWallet();
    const publicKey = keypair.publicKey();
    let balance = await fetchBalance(publicKey).catch(() => null);
    if (balance === null || Number(balance) <= 0) {
      balance = await fundWallet(publicKey);
    }
    return { keypair, publicKey, balanceXlm: balance, created };
  }

  /**
   * Make sure a wallet exists, and start Friendbot funding without
   * blocking on it. Used by the ensure_wallet action and at page boot:
   * the wallet exists immediately; funding completes in the background
   * and the pay path re-checks the balance before signing.
   */
  async function ensureWalletPublic() {
    const { keypair, created } = ensureWallet();
    const publicKey = keypair.publicKey();
    let balanceXlm = null;
    try {
      balanceXlm = await fetchBalance(publicKey);
    } catch {
      balanceXlm = null;
    }
    let funding = "funded";
    if (balanceXlm === null || Number(balanceXlm) <= 0) {
      funding = "funding";
      fundWallet(publicKey).catch(() => {
        emit("wallet.funding_failed", { address: publicKey });
      });
    }
    return {
      ok: true,
      walletExists: true,
      walletCreated: created,
      walletAddress: publicKey,
      walletExplorerUrl: EXPLORER_ACCOUNT_BASE + publicKey,
      balanceXlm,
      funding,
      budget: budgetSummary(),
      note:
        funding === "funded"
          ? "The testnet wallet is ready."
          : "The testnet wallet exists and Friendbot funding is on its way. A payment confirmed now waits for funding before signing.",
    };
  }

  /* ---------- reads ---------- */

  async function getWalletState({ includeBalance = true } = {}) {
    const address = walletAddress();
    let balanceXlm = null;
    let balanceNote = null;
    if (address && includeBalance) {
      try {
        balanceXlm = await fetchBalance(address);
        if (balanceXlm === null) balanceNote = "This wallet exists in the browser but is not funded on testnet yet.";
      } catch {
        balanceNote = "Stellar testnet could not be reached just now, so the balance is unknown.";
      }
    }
    const budget = budgetSummary();
    const today = new Date(now());
    return {
      ok: true,
      network: "stellar-testnet",
      networkName: NETWORK_NAME,
      today: today.toISOString().slice(0, 10),
      walletExists: Boolean(address),
      walletAddress: address,
      walletExplorerUrl: address ? EXPLORER_ACCOUNT_BASE + address : null,
      balanceXlm,
      balanceNote,
      serviceAccount: SERVICE_ACCOUNT,
      budget,
      services: SERVICE_IDS.map((id) => ({
        service: id,
        label: SERVICES[id].label,
        agent: SERVICES[id].agent,
        priceXlm: SERVICES[id].priceXlm,
        endpoint: SERVICES[id].endpoint,
        blurb: SERVICES[id].blurb,
      })),
      note: "Testnet XLM has no real-world value. A wallet is created and funded free in this browser when a payment is confirmed.",
    };
  }

  function checkBudget({ service, amountXlm, destination = SERVICE_ACCOUNT } = {}) {
    let amount = amountXlm;
    if (amount === undefined || amount === null || amount === "") {
      const svc = SERVICES[service];
      if (!svc) {
        return { ok: false, reason: `Unknown service "${service}". Choose one of: ${SERVICE_IDS.join(", ")}.` };
      }
      amount = svc.priceXlm;
    }
    const spent = spentTodayStroops();
    const verdict = evaluateBudget({ amountXlm: amount, destination, spentTodayStroops: spent });
    const checks = budgetChecks({ amountXlm: amount, destination, spentTodayStroops: spent });
    emit("budget.checked", { service: service || null, amountXlm: amount, allowed: verdict.allowed, reason: verdict.reason });
    return {
      ok: true,
      service: service || null,
      amountXlm: amount,
      destination,
      allowed: verdict.allowed,
      reason: verdict.reason,
      checks,
      budget: budgetSummary(),
      budgetAfterXlm: verdict.allowed ? fromStroops(toStroops(DAILY_BUDGET_XLM) - spent - toStroops(amount)) : null,
    };
  }

  /* ---------- quotes, the pay check, payment + verification ---------- */

  function validateServiceText(service, text) {
    const svc = SERVICES[service];
    if (!svc) {
      return { ok: false, reason: `Unknown service "${service}". Choose one of: ${SERVICE_IDS.join(", ")}.` };
    }
    const clean = String(text || "").trim();
    if (!clean) {
      return { ok: false, reason: "The service needs some text to work on. Ask the visitor for it first.", field: "text" };
    }
    if (clean.length > 4000) {
      return { ok: false, reason: "That text is longer than 4000 characters. Ask for a shorter text.", field: "text" };
    }
    return { ok: true, svc, text: clean };
  }

  /**
   * Price one service call (the HTTP 402 quote). Pure pricing: it issues
   * no invoice and pays nothing. The invoice is issued inside
   * payForService, after the visitor confirms.
   */
  function quoteService({ service, text, targetLanguage, amountOverrideXlm } = {}) {
    const valid = validateServiceText(service, text);
    if (!valid.ok) return valid;
    const svc = valid.svc;
    const amountXlm = amountOverrideXlm ? String(amountOverrideXlm) : svc.priceXlm;
    const budget = checkBudget({ service, amountXlm });
    emit("quote.created", {
      service,
      amountXlm,
      destination: SERVICE_ACCOUNT,
      budgetAllowed: budget.allowed,
    });
    return {
      ok: true,
      httpStatus: 402,
      error: "payment_required",
      service,
      label: svc.label,
      agent: svc.agent,
      text: valid.text,
      targetLanguage: service === "translate" ? String(targetLanguage || "Spanish") : null,
      priceXlm: svc.priceXlm,
      amountXlm,
      asset: "XLM",
      destination: SERVICE_ACCOUNT,
      network: "stellar-testnet",
      networkFeeEstimateXlm: NETWORK_FEE_ESTIMATE_XLM,
      totalXlm: addXlm(amountXlm, NETWORK_FEE_ESTIMATE_XLM),
      accepts: [
        {
          scheme: "exact",
          network: "stellar:testnet",
          asset: "XLM",
          amount: amountXlm,
          payTo: SERVICE_ACCOUNT,
        },
      ],
      budgetAllowed: budget.allowed,
      budgetReason: budget.reason,
      budgetChecks: budget.checks,
      budgetAfterXlm: budget.budgetAfterXlm,
      note: "HTTP 402: payment first, answer second. Nothing has been paid yet; the invoice is issued when the visitor confirms the payment.",
    };
  }

  function issueInvoice({ service, text, targetLanguage }) {
    const svc = SERVICES[service];
    const id = randomInvoiceId();
    const issuedAt = now();
    const invoice = {
      id,
      service,
      text,
      targetLanguage: service === "translate" ? String(targetLanguage || "Spanish") : null,
      amountXlm: svc.priceXlm,
      asset: "XLM",
      destination: SERVICE_ACCOUNT,
      memo: id,
      network: "stellar-testnet",
      createdAt: new Date(issuedAt).toISOString(),
      expiresAt: new Date(issuedAt + INVOICE_TTL_MS).toISOString(),
      status: "issued",
      txHash: null,
      answerDelivered: false,
    };
    saveInvoice(invoice);
    return invoice;
  }

  function findRetryableInvoice(service, text) {
    const all = Object.values(loadInvoices());
    return (
      all.find(
        (inv) => inv.status === "paid" && inv.service === service && inv.text === text && !inv.answerDelivered,
      ) || null
    );
  }

  /**
   * The synchronous read-only check behind the confirmation dialog and
   * the payment. It changes nothing and touches no network: service and
   * text are validated, then the budget rules run on the service price.
   * A missing wallet is not a refusal: after confirmation a free testnet
   * wallet is created and funded before signing.
   */
  function checkPay({ service, text, targetLanguage } = {}) {
    const valid = validateServiceText(service, text);
    if (!valid.ok) return valid;
    const svc = valid.svc;
    const budget = checkBudget({ service, amountXlm: svc.priceXlm });
    if (!budget.allowed) {
      return { ok: false, reason: budget.reason, budgetChecks: budget.checks };
    }
    const retry = findRetryableInvoice(service, valid.text);
    return {
      ok: true,
      service,
      text: valid.text,
      targetLanguage: service === "translate" ? String(targetLanguage || "Spanish") : null,
      amountXlm: svc.priceXlm,
      alreadyPaid: Boolean(retry),
      retryInvoiceId: retry ? retry.id : null,
      budgetChecks: budget.checks,
      details: payDetails(svc, valid.text, budget, Boolean(retry)),
    };
  }

  function payDetails(svc, text, budget, alreadyPaid) {
    return {
      Service: `${svc.label} (${svc.endpoint})`,
      Price: `${svc.priceXlm} XLM (testnet)`,
      "Network fee": `${NETWORK_FEE_ESTIMATE_XLM} XLM (estimate)`,
      Total: `${addXlm(svc.priceXlm, NETWORK_FEE_ESTIMATE_XLM)} XLM`,
      Destination: SERVICE_ACCOUNT,
      "Budget after": `${budget.budgetAfterXlm} XLM of ${DAILY_BUDGET_XLM} XLM left today`,
      "Text (first 80 chars)": text.length > 80 ? text.slice(0, 80) + "…" : text,
      "Already paid": alreadyPaid
        ? "Yes — confirming only retries the answer, it does not pay again"
        : "No",
    };
  }

  async function submitPayment({ keypair, invoice }) {
    const s = sdk();
    const horizon = new s.Horizon.Server(HORIZON_URL);
    const account = await horizon.loadAccount(keypair.publicKey());
    const tx = new s.TransactionBuilder(account, {
      fee: s.BASE_FEE,
      networkPassphrase: s.Networks.TESTNET,
    })
      .addOperation(
        s.Operation.payment({
          destination: invoice.destination,
          asset: s.Asset.native(),
          amount: String(invoice.amountXlm),
        }),
      )
      .addMemo(s.Memo.text(invoice.id))
      .setTimeout(120)
      .build();
    tx.sign(keypair);
    // Submit the signed envelope directly: Horizon wants
    // application/x-www-form-urlencoded for transaction posts.
    const xdr = tx.toEnvelope().toXDR("base64");
    const res = await fetchImpl(`${HORIZON_URL}/transactions`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "tx=" + encodeURIComponent(xdr),
    });
    const data = await res.json().catch(() => ({}));
    if (data && data.hash) return data.hash;
    const codes = data && data.extras && data.extras.result_codes;
    const opCodes = codes ? (codes.operations || []).join(", ") : "";
    if (codes && codes.transaction === "tx_bad_seq") {
      throw new Error("The wallet sequence number was stale. Confirm again and the agent will reload the account.");
    }
    if (opCodes.includes("op_underfunded")) {
      throw new Error("Not enough testnet XLM for this payment plus the network fee. Fund the wallet with Friendbot and try again.");
    }
    throw new Error(
      codes
        ? `Horizon rejected the transaction (${codes.transaction}${opCodes ? " / " + opCodes : ""}). No payment was made.`
        : `The payment could not be submitted (Horizon HTTP ${res.status}). No payment was made.`,
    );
  }

  async function fetchTxAndOps(txHash) {
    const txRes = await fetchWithTimeout(
      `${HORIZON_URL}/transactions/${txHash}`,
      { headers: { Accept: "application/json" } },
      10000,
    );
    if (txRes.status === 404) return { tx: null, operations: [] };
    if (!txRes.ok) throw new Error(`Horizon HTTP ${txRes.status}`);
    const tx = await txRes.json();
    const opsRes = await fetchWithTimeout(
      `${HORIZON_URL}/transactions/${txHash}/operations?limit=100`,
      { headers: { Accept: "application/json" } },
      10000,
    );
    if (!opsRes.ok) throw new Error(`Horizon HTTP ${opsRes.status}`);
    const opsData = await opsRes.json();
    return { tx, operations: (opsData._embedded && opsData._embedded.records) || [] };
  }

  async function verifyReceipt({ txHash, invoiceId, pollAttempts = 3 } = {}) {
    const hash = String(txHash || "").trim();
    if (!/^[0-9a-fA-F]{64}$/.test(hash)) {
      return { ok: false, code: "invalid_hash", reason: `"${hash}" is not a Stellar transaction hash (64 hex characters).` };
    }
    if (redeemedSet().has(hash)) {
      emit("replay.rejected", { txHash: hash });
      return {
        ok: false,
        code: "payment_already_redeemed",
        status: 409,
        reason: "This transaction hash has already been redeemed. Each payment unlocks exactly one answer.",
        txHash: hash,
        explorerUrl: EXPLORER_TX_BASE + hash,
      };
    }
    let invoice = invoiceId ? getInvoice(invoiceId) : null;
    let last = null;
    for (let attempt = 1; attempt <= Math.max(1, pollAttempts); attempt += 1) {
      let fetched;
      try {
        fetched = await fetchTxAndOps(hash);
      } catch (err) {
        return {
          ok: false,
          code: "horizon_unreachable",
          reason: `Horizon could not be reached to verify this payment (${err.message}). Nothing was redeemed.`,
          txHash: hash,
          explorerUrl: EXPLORER_TX_BASE + hash,
        };
      }
      const { tx, operations } = fetched;
      if (!invoice && tx && tx.memo) invoice = getInvoice(tx.memo);
      if (!tx) {
        last = { ok: false, code: "payment_not_found", reason: "Horizon does not know this transaction yet." };
        if (attempt < pollAttempts) {
          await sleep(2000);
          continue;
        }
        break;
      }
      if (!invoice) {
        last = {
          ok: false,
          code: "unknown_invoice",
          reason: `Memo "${tx.memo || ""}" does not match any invoice this site issued.`,
        };
        break;
      }
      const verdict = verifyPaymentData(tx, operations, invoice);
      last = verdict.ok
        ? {
            ok: true,
            code: verdict.code,
            reason: verdict.detail,
            txHash: hash,
            invoiceId: invoice.id,
            amountXlm: invoice.amountXlm,
            destination: invoice.destination,
            explorerUrl: EXPLORER_TX_BASE + hash,
          }
        : { ok: false, code: verdict.code, reason: verdict.detail, txHash: hash, invoiceId: invoice.id, explorerUrl: EXPLORER_TX_BASE + hash };
      break;
    }
    emit(last && last.ok ? "verify.done" : "verify.failed", { txHash: hash, code: last && last.code });
    return last;
  }

  async function generateAnswer(invoice) {
    if (deps.aiAnswer) return deps.aiAnswer(invoice.service, invoice.text, invoice.targetLanguage);
    return freeRouteAnswer(invoice.service, invoice.text, invoice.targetLanguage);
  }

  async function fetchWithTimeout(url, options, ms) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), ms);
    try {
      return await fetchImpl(url, { ...options, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function freeRouteAnswer(service, text, targetLanguage) {
    const prompt = buildPromptFor(service, text, targetLanguage);
    const models = ["Qwen3.8-27B", "gpt-oss-20b", "Mistral-Small-3.2-24B-Instruct-2506", "Qwen3.5-9B"];
    const attempts = models.map(async (model) => {
      const res = await fetchWithTimeout(
        "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: 600 }),
        },
        20000,
      );
      const data = await res.json().catch(() => ({}));
      const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
      if (res.ok && content && content.trim()) return { text: cleanAnswer(content), source: `${model} (OVHcloud)` };
      throw new Error(`OVH ${model} HTTP ${res.status}`);
    });
    attempts.push(
      (async () => {
        const url = "https://text.pollinations.ai/" + encodeURIComponent(prompt) + "?model=openai-fast";
        const res = await fetchWithTimeout(url, {}, 25000);
        const body = (await res.text()).trim();
        if (!res.ok || !body || body.charAt(0) === "{" || body.includes("Free limit reached")) {
          throw new Error("Pollinations unavailable");
        }
        return { text: cleanAnswer(body), source: "openai-fast (Pollinations)" };
      })(),
    );
    try {
      return await Promise.any(attempts);
    } catch {
      throw new Error("All AI routes are unavailable right now.");
    }
  }

  function receiptFor(invoice, txHash, answerResult) {
    const budget = budgetSummary();
    return {
      ok: true,
      service: invoice.service,
      label: SERVICES[invoice.service].label,
      invoiceId: invoice.id,
      amountXlm: invoice.amountXlm,
      networkFeeEstimateXlm: NETWORK_FEE_ESTIMATE_XLM,
      totalXlm: addXlm(invoice.amountXlm, NETWORK_FEE_ESTIMATE_XLM),
      destination: invoice.destination,
      txHash,
      explorerUrl: EXPLORER_TX_BASE + txHash,
      verifiedOnHorizon: true,
      answer: answerResult ? answerResult.text : null,
      answerSource: answerResult ? answerResult.source : null,
      answerRetryable: !answerResult,
      budgetAfterXlm: budget.remainingTodayXlm,
      budget,
      note: answerResult
        ? "Payment verified on Horizon before the answer was unlocked. The transaction hash is the receipt."
        : "Your payment is made and verified. The answer routes are busy: confirm the same service and text again to retry the answer free — it will not pay twice.",
    };
  }

  /**
   * Pay for one service call. The runtime asks the visitor to confirm
   * before this runs (effect "irreversible" in site-actions.js). The
   * budget rules are checked again here, before signing: a refusal sends
   * no transaction. The invoice is issued here, after confirmation.
   */
  async function payForService({ service, text, targetLanguage } = {}) {
    const check = checkPay({ service, text, targetLanguage });
    if (!check.ok) {
      emit("pay.refused", { service, reason: check.reason });
      return { ok: false, reason: check.reason, budgetChecks: check.budgetChecks || null };
    }

    if (check.alreadyPaid) {
      const invoice = getInvoice(check.retryInvoiceId);
      emit("answer.retry", { invoiceId: invoice.id, txHash: invoice.txHash });
      try {
        const answer = await generateAnswer(invoice);
        invoice.answerDelivered = true;
        saveInvoice(invoice);
        emit("answer.done", { invoiceId: invoice.id, txHash: invoice.txHash, retried: true });
        return receiptFor(invoice, invoice.txHash, answer);
      } catch {
        return receiptFor(invoice, invoice.txHash, null);
      }
    }

    const invoice = issueInvoice({ service, text: check.text, targetLanguage });
    emit("pay.started", { invoiceId: invoice.id, service, amountXlm: invoice.amountXlm });

    let wallet;
    try {
      wallet = await ensureFundedWallet();
    } catch (err) {
      emit("pay.failed", { invoiceId: invoice.id, reason: err.message });
      return { ok: false, reason: `The testnet wallet could not be prepared: ${err.message}` };
    }

    let txHash;
    try {
      txHash = await submitPayment({ keypair: wallet.keypair, invoice });
    } catch (err) {
      emit("pay.failed", { invoiceId: invoice.id, reason: err.message });
      return { ok: false, reason: err.message };
    }
    emit("pay.submitted", { invoiceId: invoice.id, txHash, explorerUrl: EXPLORER_TX_BASE + txHash });

    emit("verify.started", { invoiceId: invoice.id, txHash });
    const verdict = await verifyReceipt({ txHash, invoiceId: invoice.id, pollAttempts: 15 });
    if (!verdict.ok) {
      emit("pay.failed", { invoiceId: invoice.id, txHash, reason: verdict.reason });
      return {
        ok: false,
        reason: `The payment was submitted but verification failed: ${verdict.reason}`,
        txHash,
        explorerUrl: EXPLORER_TX_BASE + txHash,
      };
    }

    markRedeemed(txHash);
    addSpent(toStroops(invoice.amountXlm));
    invoice.status = "paid";
    invoice.txHash = txHash;
    invoice.paidAt = new Date(now()).toISOString();
    saveInvoice(invoice);
    appendLedger({
      invoiceId: invoice.id,
      service: invoice.service,
      amountXlm: invoice.amountXlm,
      txHash,
      explorerUrl: EXPLORER_TX_BASE + txHash,
      at: invoice.paidAt,
    });
    notifyWalletChanged();
    emit("pay.verified", { invoiceId: invoice.id, txHash });

    let answer = null;
    try {
      answer = await generateAnswer(invoice);
      invoice.answerDelivered = true;
      saveInvoice(invoice);
      emit("answer.done", { invoiceId: invoice.id, txHash });
    } catch {
      emit("answer.failed", { invoiceId: invoice.id, txHash });
    }
    return receiptFor(invoice, txHash, answer);
  }

  function getLedger() {
    const entries = loadLedger();
    return {
      ok: true,
      entries,
      count: entries.length,
      lastTxHash: entries.length ? entries[entries.length - 1].txHash : null,
      budget: budgetSummary(),
      walletAddress: walletAddress(),
      note: entries.length
        ? "Each entry is a verified Stellar testnet payment. Open the explorer link to inspect it."
        : "No payments yet in this browser. A paid call will appear here with its transaction link.",
    };
  }

  return {
    onEvent,
    emit,
    getWalletState,
    checkBudget,
    quoteService,
    checkPay,
    payForService,
    verifyReceipt,
    getLedger,
    budgetSummary,
    spentTodayStroops,
    redeemedSet,
    getInvoice,
    walletAddress,
    ensureWallet,
    ensureFundedWallet,
    ensureWalletPublic,
    issueInvoice,
    _storage: storage,
  };
}

let browserCore = null;

/** The shared browser core used by the actions and the page controls. */
export function getBrowserCore() {
  if (!browserCore) browserCore = createCore();
  return browserCore;
}
