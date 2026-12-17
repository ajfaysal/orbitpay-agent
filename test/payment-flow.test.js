// Payment-flow tests with a mocked Horizon verifier and a fake AI backend.
// These run offline and deterministically; the live testnet path is covered
// by scripts/demo.js and test/live-testnet.test.js.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { createApp } from '../server/app.js';
import { AiBackendError } from '../server/ai.js';
import { OrbitPayAgent } from '../agent/agent.js';
import { readLedger } from '../agent/ledger.js';
import { toStroops } from '../shared/stellar.js';

const serverKeypair = Keypair.random();
const agentKeypair = Keypair.random();
const tmp = mkdtempSync(join(tmpdir(), 'orbitpay-test-'));

const config = {
  port: 0,
  horizonUrl: 'https://horizon-testnet.stellar.org',
  friendbotUrl: 'https://friendbot.stellar.org',
  agentSecret: agentKeypair.secret(),
  agentPublic: agentKeypair.publicKey(),
  serverSecret: serverKeypair.secret(),
  serverPublic: serverKeypair.publicKey(),
  prices: { summarize: '0.10', ask: '0.05', translate: '0.05', sentiment: '0.03' },
  budget: { perCallCapXlm: '0.50', dailyBudgetXlm: '5' },
  invoiceTtlMs: 10 * 60 * 1000,
  ledgerPath: join(tmp, 'ledger.json'),
  redemptionsPath: join(tmp, 'redemptions.json'),
};

// Fake Horizon verifier: tests register what each fake tx hash "contains".
const fakeChain = new Map();
async function fakeVerifyPayment(txHash) {
  return fakeChain.get(txHash) ?? { status: 'not_found' };
}

let aiShouldFail = false;
const fakeAi = {
  async summarizeText(text) {
    if (aiShouldFail) throw new AiBackendError('fake backend down');
    return `Summary of: ${text.slice(0, 24)}…`;
  },
  async answerQuestion(question) {
    return `Answer to: ${question}`;
  },
  async translateText(text, targetLanguage) {
    return `[${targetLanguage}] ${text}`;
  },
  async sentimentText() {
    return 'Sentiment: positive\nThe text sounds upbeat.';
  },
};

let server;
let baseUrl;

before(async () => {
  const app = createApp({ config, verifyPayment: fakeVerifyPayment, ai: fakeAi });
  server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function post(path, body, txHash) {
  const headers = { 'content-type': 'application/json' };
  if (txHash) headers['x-payment-tx'] = txHash;
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function registerPayment(txHash, memo, amountXlm, to = config.serverPublic) {
  fakeChain.set(txHash, {
    status: 'ok',
    memo,
    payments: [{ to, amountStroops: toStroops(amountXlm) }],
  });
}

test('unpaid request gets HTTP 402 with a well-formed invoice', async () => {
  const { status, body } = await post('/api/summarize', { text: 'hello world' });
  assert.equal(status, 402);
  assert.equal(body.error, 'payment_required');
  assert.equal(body.invoice.amount, '0.10');
  assert.equal(body.invoice.destination, config.serverPublic);
  assert.equal(body.invoice.memo, body.invoice.id);
  assert.ok(body.invoice.memo.length <= 28, 'memo must fit the Stellar text memo limit');
});

test('valid payment proof serves the AI result (402 -> pay -> 200)', async () => {
  const unpaid = await post('/api/summarize', { text: 'a long text about payments' });
  const invoice = unpaid.body.invoice;
  registerPayment('tx-valid-1', invoice.id, '0.10');

  const paid = await post('/api/summarize', { text: 'a long text about payments' }, 'tx-valid-1');
  assert.equal(paid.status, 200);
  assert.match(paid.body.result, /Summary of:/);
  assert.equal(paid.body.payment.invoiceId, invoice.id);
  assert.equal(paid.body.payment.txHash, 'tx-valid-1');
});

test('replaying a redeemed tx hash is rejected with 409', async () => {
  const replay = await post('/api/summarize', { text: 'a long text about payments' }, 'tx-valid-1');
  assert.equal(replay.status, 409);
  assert.equal(replay.body.error, 'payment_already_redeemed');
});

test('underpayment is rejected', async () => {
  const unpaid = await post('/api/ask', { question: 'why?' });
  registerPayment('tx-underpaid', unpaid.body.invoice.id, '0.01');
  const paid = await post('/api/ask', { question: 'why?' }, 'tx-underpaid');
  assert.equal(paid.status, 402);
  assert.equal(paid.body.error, 'payment_invalid');
});

test('payment to the wrong destination is rejected', async () => {
  const unpaid = await post('/api/ask', { question: 'why?' });
  registerPayment('tx-wrong-dest', unpaid.body.invoice.id, '0.05', agentKeypair.publicKey());
  const paid = await post('/api/ask', { question: 'why?' }, 'tx-wrong-dest');
  assert.equal(paid.status, 402);
  assert.equal(paid.body.error, 'payment_invalid');
});

test('unknown invoice memo is rejected', async () => {
  registerPayment('tx-unknown-memo', 'inv_doesnotexist', '0.10');
  const paid = await post('/api/summarize', { text: 'x' }, 'tx-unknown-memo');
  assert.equal(paid.status, 402);
  assert.equal(paid.body.error, 'unknown_invoice');
});

test('unknown tx hash reports payment_not_found (agent may retry)', async () => {
  const paid = await post('/api/summarize', { text: 'x' }, 'tx-never-seen');
  assert.equal(paid.status, 402);
  assert.equal(paid.body.error, 'payment_not_found');
});

test('AI failure returns 502 and the same proof can be retried', async () => {
  const unpaid = await post('/api/summarize', { text: 'retry me' });
  registerPayment('tx-retry', unpaid.body.invoice.id, '0.10');

  aiShouldFail = true;
  const failed = await post('/api/summarize', { text: 'retry me' }, 'tx-retry');
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error, 'ai_backend_unavailable');

  aiShouldFail = false;
  const retried = await post('/api/summarize', { text: 'retry me' }, 'tx-retry');
  assert.equal(retried.status, 200);
  assert.match(retried.body.result, /Summary of:/);
});

test('agent refuses to pay when the per-call cap is below the price', async () => {
  const agent = new OrbitPayAgent({
    config,
    apiBaseUrl: baseUrl,
    budgetOverride: { perCallCapXlm: '0.01' },
  });
  const result = await agent.callPaidApi('/api/summarize', { text: 'too expensive for my cap' });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'budget_rejected');
  assert.match(result.reason, /per-call cap/);

  const entries = readLedger(config.ledgerPath);
  const rejection = entries.find((e) => e.invoiceId === result.invoice.id);
  assert.equal(rejection.status, 'rejected');
  assert.equal(rejection.txHash, null);
});

test('agent refuses to pay a destination outside its allowlist', async () => {
  const agent = new OrbitPayAgent({
    config,
    apiBaseUrl: baseUrl,
    allowedDestinations: [agentKeypair.publicKey()], // server account not allowlisted
  });
  const result = await agent.callPaidApi('/api/ask', { question: 'anyone there?' });
  assert.equal(result.ok, false);
  assert.equal(result.stage, 'budget_rejected');
  assert.match(result.reason, /allowlist/);
});

test('402 invoice carries an x402-style accepts array', async () => {
  const { status, body } = await post('/api/ask', { question: 'interop?' });
  assert.equal(status, 402);
  assert.ok(Array.isArray(body.invoice.accepts));
  const entry = body.invoice.accepts[0];
  assert.equal(entry.scheme, 'exact');
  assert.equal(entry.network, 'stellar:testnet');
  assert.equal(entry.asset, 'XLM');
  assert.equal(entry.amount, '0.05');
  assert.equal(entry.payTo, config.serverPublic);
  assert.equal(entry.memo, body.invoice.id);
});

test('X-PAYMENT header alias redeems a payment like X-Payment-Tx', async () => {
  const unpaid = await post('/api/ask', { question: 'alias check' });
  registerPayment('tx-alias', unpaid.body.invoice.id, '0.05');
  const res = await fetch(`${baseUrl}/api/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-payment': 'tx-alias' },
    body: JSON.stringify({ question: 'alias check' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.match(body.result, /Answer to:/);
});

test('translate endpoint runs the same 402 -> pay -> 200 flow', async () => {
  const unpaid = await post('/api/translate', { text: 'Good morning', targetLanguage: 'Spanish' });
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.body.invoice.amount, '0.05');
  registerPayment('tx-translate', unpaid.body.invoice.id, '0.05');
  const paid = await post(
    '/api/translate',
    { text: 'Good morning', targetLanguage: 'Spanish' },
    'tx-translate',
  );
  assert.equal(paid.status, 200);
  assert.match(paid.body.result, /\[Spanish\] Good morning/);
});

test('sentiment endpoint runs the same 402 -> pay -> 200 flow', async () => {
  const unpaid = await post('/api/sentiment', { text: 'I love this flow' });
  assert.equal(unpaid.status, 402);
  assert.equal(unpaid.body.invoice.amount, '0.03');
  registerPayment('tx-sentiment', unpaid.body.invoice.id, '0.03');
  const paid = await post('/api/sentiment', { text: 'I love this flow' }, 'tx-sentiment');
  assert.equal(paid.status, 200);
  assert.match(paid.body.result, /Sentiment: positive/);
});

test('responses carry basic security headers', async () => {
  const res = await fetch(`${baseUrl}/api/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ question: 'headers?' }),
  });
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
});
