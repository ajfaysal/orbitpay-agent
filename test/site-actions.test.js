// Tests for the browser core (docs/orbitpay-core.js), the site actions
// (docs/site-actions.js) and the confirmation dialog details (docs/site.js).
// Everything runs offline: Horizon, Friendbot and the answer routes are
// faked through the core's injected dependencies.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createCore,
  evaluateBudget,
  verifyPaymentData,
  toStroops,
  SERVICES,
  SERVICE_ACCOUNT,
  LS_SPENT,
  LS_REDEEMED,
  LS_SECRET,
} from '../docs/orbitpay-core.js';
import { registerActions } from '../docs/site-actions.js';
import { OrbitPayMount } from '../docs/site.js';
import { getBrowserCore } from '../docs/orbitpay-core.js';

const FAKE_HASH = 'a'.repeat(64);
const INVOICE_ID = 'inv_test123456';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function fakeSdk() {
  const keypair = {
    publicKey: () => 'GTESTWALLETAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    secret: () => 'STESTSECRETAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  };
  return {
    Keypair: {
      random: () => keypair,
      fromSecret: () => keypair,
    },
    Horizon: {
      Server: class {
        async loadAccount(publicKey) {
          return { accountId: () => publicKey, sequence: '1' };
        }
      },
    },
    TransactionBuilder: class {
      addOperation() { return this; }
      addMemo() { return this; }
      setTimeout() { return this; }
      build() {
        return {
          sign() {},
          toEnvelope: () => ({ toXDR: () => 'fake-xdr' }),
        };
      }
    },
    Operation: { payment: (args) => args },
    Asset: { native: () => 'native' },
    Memo: { text: (value) => value },
    Networks: { TESTNET: 'Test SDF Network ; September 2015' },
    BASE_FEE: '100',
  };
}

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/** A fake Horizon + Friendbot. Records every request for assertions. */
function fakeFetch({ txMemo = INVOICE_ID, txAmount = '0.10', txTo = SERVICE_ACCOUNT, txSuccessful = true } = {}) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET' });
    const u = String(url);
    if (u.startsWith('https://friendbot.stellar.org')) return jsonResponse({});
    if (u.includes('/accounts/')) {
      return jsonResponse({ balances: [{ asset_type: 'native', balance: '10000.0000000' }] });
    }
    if (u.endsWith('/transactions') && options.method === 'POST') return jsonResponse({ hash: FAKE_HASH });
    if (u.includes(`/transactions/${FAKE_HASH}/operations`)) {
      return jsonResponse({
        _embedded: { records: [{ type: 'payment', asset_type: 'native', to: txTo, amount: txAmount }] },
      });
    }
    if (u.includes(`/transactions/${FAKE_HASH}`)) {
      return jsonResponse({ successful: txSuccessful, memo_type: 'text', memo: txMemo });
    }
    return jsonResponse({}, 404);
  };
  impl.calls = calls;
  impl.posts = () => calls.filter((c) => c.method === 'POST' && c.url.endsWith('/transactions'));
  return impl;
}

function makeCore(overrides = {}) {
  const storage = overrides.storage || memoryStorage();
  const fetchImpl = overrides.fetchImpl || fakeFetch();
  const core = createCore({
    storage,
    fetchImpl,
    sdk: fakeSdk(),
    randomInvoiceId: () => INVOICE_ID,
    sleep: async () => {},
    aiAnswer: overrides.aiAnswer || (async () => ({ text: 'A short summary.', source: 'fake (test)' })),
  });
  return { core, storage, fetchImpl };
}

function seedSpent(storage, xlm) {
  storage.setItem(
    LS_SPENT,
    JSON.stringify({ date: new Date().toISOString().slice(0, 10), stroops: toStroops(xlm).toString() }),
  );
}

/* ---------- budget rules ---------- */

test('budget refuses an over-cap amount before signing', () => {
  const verdict = evaluateBudget({ amountXlm: '2.00', destination: SERVICE_ACCOUNT, spentTodayStroops: 0n });
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /per-call cap/);
});

test('budget refuses a non-allowlisted destination', () => {
  const verdict = evaluateBudget({ amountXlm: '0.10', destination: 'GOTHERACCOUNT', spentTodayStroops: 0n });
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /allowlist/);
});

test('budget refuses when the daily budget would be exceeded', () => {
  const verdict = evaluateBudget({
    amountXlm: '0.10',
    destination: SERVICE_ACCOUNT,
    spentTodayStroops: toStroops('4.95'),
  });
  assert.equal(verdict.allowed, false);
  assert.match(verdict.reason, /daily budget/);
});

test('budget allows a normal service price', () => {
  const verdict = evaluateBudget({ amountXlm: '0.10', destination: SERVICE_ACCOUNT, spentTodayStroops: 0n });
  assert.equal(verdict.allowed, true);
});

test('pay refuses before signing when the daily budget is exhausted', async () => {
  const { core, storage, fetchImpl } = makeCore();
  seedSpent(storage, '4.95');
  const result = await core.payForService({ service: 'summarize', text: 'Some market text.' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /daily budget/);
  assert.equal(fetchImpl.posts().length, 0, 'no transaction may be submitted');
});

/* ---------- quotes ---------- */

test('quote totals equal price plus the network fee estimate', () => {
  const { core } = makeCore();
  const quote = core.quoteService({ service: 'summarize', text: 'Long text to summarise.' });
  assert.equal(quote.ok, true);
  assert.equal(quote.httpStatus, 402);
  assert.equal(quote.amountXlm, '0.10');
  assert.equal(quote.totalXlm, '0.10001');
  assert.equal(quote.destination, SERVICE_ACCOUNT);
  assert.equal(quote.budgetAllowed, true);
});

test('quote prices match the service catalog for every service', () => {
  const { core } = makeCore();
  for (const [id, svc] of Object.entries(SERVICES)) {
    const quote = core.quoteService({ service: id, text: 'Sample text.' });
    assert.equal(quote.amountXlm, svc.priceXlm, id);
  }
});

test('quote refuses missing text without issuing anything payable', () => {
  const { core } = makeCore();
  const quote = core.quoteService({ service: 'ask', text: '   ' });
  assert.equal(quote.ok, false);
  assert.match(quote.reason, /needs some text/);
});

/* ---------- wallet state ---------- */

test('wallet state succeeds with no wallet yet', async () => {
  const { core } = makeCore();
  const state = await core.getWalletState();
  assert.equal(state.ok, true);
  assert.equal(state.walletExists, false);
  assert.equal(state.services.length, 4);
  assert.equal(state.budget.remainingTodayXlm, '5');
});

test('ensure_wallet creates a wallet once and keeps it', async () => {
  const { core, storage } = makeCore();
  const first = await core.ensureWalletPublic();
  assert.equal(first.ok, true);
  assert.equal(first.walletCreated, true);
  const secret = storage.getItem(LS_SECRET);
  assert.ok(secret);
  const second = await core.ensureWalletPublic();
  assert.equal(second.walletCreated, false);
  assert.equal(storage.getItem(LS_SECRET), secret);
});

/* ---------- payment flow ---------- */

test('a confirmed payment verifies on Horizon and unlocks the answer', async () => {
  const { core, storage, fetchImpl } = makeCore();
  const result = await core.payForService({ service: 'summarize', text: 'Markets moved today.' });
  assert.equal(result.ok, true);
  assert.equal(result.txHash, FAKE_HASH);
  assert.equal(result.verifiedOnHorizon, true);
  assert.equal(result.answer, 'A short summary.');
  assert.equal(fetchImpl.posts().length, 1);
  assert.equal(core.spentTodayStroops(), toStroops('0.10'));
  assert.ok(core.redeemedSet().has(FAKE_HASH));
  const ledger = core.getLedger();
  assert.equal(ledger.count, 1);
  assert.equal(ledger.lastTxHash, FAKE_HASH);
  assert.ok(storage.getItem(LS_REDEEMED).includes(FAKE_HASH));
});

test('a paid call with busy answer routes retries the answer without paying twice', async () => {
  let attempts = 0;
  const { core, fetchImpl } = makeCore({
    aiAnswer: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('routes busy');
      return { text: 'Retried answer.', source: 'fake (test)' };
    },
  });
  const first = await core.payForService({ service: 'ask', text: 'Why micropayments?' });
  assert.equal(first.ok, true);
  assert.equal(first.answer, null);
  assert.equal(first.answerRetryable, true);
  const second = await core.payForService({ service: 'ask', text: 'Why micropayments?' });
  assert.equal(second.ok, true);
  assert.equal(second.answer, 'Retried answer.');
  assert.equal(fetchImpl.posts().length, 1, 'the retry must not submit a second payment');
});

/* ---------- replay + verifier ---------- */

test('replaying a redeemed hash is rejected', async () => {
  const { core, storage } = makeCore();
  storage.setItem(LS_REDEEMED, JSON.stringify([FAKE_HASH]));
  const verdict = await core.verifyReceipt({ txHash: FAKE_HASH });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'payment_already_redeemed');
  assert.equal(verdict.status, 409);
});

test('verifier rejects a wrong memo', () => {
  const verdict = verifyPaymentData(
    { successful: true, memo_type: 'text', memo: 'inv_other00000' },
    [{ type: 'payment', asset_type: 'native', to: SERVICE_ACCOUNT, amount: '0.10' }],
    { id: INVOICE_ID, amountXlm: '0.10', destination: SERVICE_ACCOUNT },
  );
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'unknown_invoice');
});

test('verifier rejects a payment to the wrong destination', () => {
  const verdict = verifyPaymentData(
    { successful: true, memo_type: 'text', memo: INVOICE_ID },
    [{ type: 'payment', asset_type: 'native', to: 'GWRONGDESTINATION', amount: '0.10' }],
    { id: INVOICE_ID, amountXlm: '0.10', destination: SERVICE_ACCOUNT },
  );
  assert.equal(verdict.ok, false);
  assert.match(verdict.detail, /service account/);
});

test('verifier rejects an underpayment', () => {
  const verdict = verifyPaymentData(
    { successful: true, memo_type: 'text', memo: INVOICE_ID },
    [{ type: 'payment', asset_type: 'native', to: SERVICE_ACCOUNT, amount: '0.05' }],
    { id: INVOICE_ID, amountXlm: '0.10', destination: SERVICE_ACCOUNT },
  );
  assert.equal(verdict.ok, false);
  assert.match(verdict.detail, /at least 0.10 XLM/);
});

test('verifier rejects an unsuccessful transaction', () => {
  const verdict = verifyPaymentData(
    { successful: false, memo_type: 'text', memo: INVOICE_ID },
    [{ type: 'payment', asset_type: 'native', to: SERVICE_ACCOUNT, amount: '0.10' }],
    { id: INVOICE_ID, amountXlm: '0.10', destination: SERVICE_ACCOUNT },
  );
  assert.equal(verdict.ok, false);
  assert.match(verdict.detail, /not successful/);
});

test('verify_receipt refuses a malformed hash quickly', async () => {
  const { core } = makeCore();
  const verdict = await core.verifyReceipt({ txHash: 'Stage 1 check' });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.code, 'invalid_hash');
});

/* ---------- action registry ---------- */

function registeredActions() {
  const defs = new Map();
  registerActions({ register: (def) => defs.set(def.name, def) });
  return defs;
}

test('the pay action is flagged irreversible and the rest are read or write', () => {
  const defs = registeredActions();
  assert.equal(defs.get('pay_for_service').effect, 'irreversible');
  assert.equal(defs.get('get_wallet_state').effect, 'read');
  assert.equal(defs.get('quote_service').effect, 'read');
  assert.equal(defs.get('check_budget').effect, 'read');
  assert.equal(defs.get('verify_receipt').effect, 'read');
  assert.equal(defs.get('get_ledger').effect, 'read');
  assert.equal(defs.get('ensure_wallet').effect, 'write');
});

test('every action is local-only with a schema and an execute function', () => {
  const defs = registeredActions();
  assert.equal(defs.size, 7);
  for (const def of defs.values()) {
    assert.equal(def.availability, undefined, def.name);
    assert.equal(def.inputSchema.type, 'object', def.name);
    assert.equal(typeof def.execute, 'function', def.name);
    assert.ok(def.description.length > 40, def.name);
  }
});

test('the pay schema is self-contained: service, text, optional language', () => {
  const defs = registeredActions();
  const schema = defs.get('pay_for_service').inputSchema;
  assert.deepEqual(schema.required, ['service', 'text']);
  assert.deepEqual(Object.keys(schema.properties).sort(), ['service', 'targetLanguage', 'text']);
  assert.deepEqual(schema.properties.service.enum, ['summarize', 'ask', 'translate', 'sentiment']);
});

/* ---------- confirmation dialog details ---------- */

test('dialog details show service, price, fee, total, destination and budget after', () => {
  const details = OrbitPayMount.reviewDetails('pay_for_service', {
    service: 'summarize',
    text: 'XLM rose after a payments partnership announcement.',
  });
  assert.equal(details.refusal, undefined);
  assert.match(details.Service, /Summarize/);
  assert.equal(details.Price, '0.10 XLM (testnet)');
  assert.equal(details.Total, '0.10001 XLM');
  assert.equal(details.Destination, SERVICE_ACCOUNT);
  assert.match(details['Budget after'], /4\.9 XLM of 5 XLM/);
  assert.match(details['Text (first 80 chars)'], /XLM rose/);
});

test('dialog details refuse when the budget check fails, so no dialog opens', () => {
  const core = getBrowserCore();
  seedSpent(core._storage, '4.95');
  try {
    const details = OrbitPayMount.reviewDetails('pay_for_service', {
      service: 'summarize',
      text: 'XLM rose after a payments partnership announcement.',
    });
    assert.match(details.refusal, /daily budget/);
  } finally {
    core._storage.removeItem(LS_SPENT);
  }
});

test('dialog words are filled in and name the action', () => {
  const dialog = OrbitPayMount.DIALOGS.pay_for_service;
  assert.equal(dialog.title, 'Pay for this service?');
  assert.match(dialog.confirm, /Pay/);
  assert.match(dialog.decline, /Don't pay/);
  assert.match(dialog.sentence, /testnet/);
});
