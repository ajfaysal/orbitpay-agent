// Security tests: rate limiting on the API surface, and XSS-safe rendering
// invariants for the public website (docs/index.html). The website checks are
// static by design: AI answers, user input, and on-chain memos must be
// rendered via textContent/DOM nodes, never interpolated into innerHTML.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { createApp } from '../server/app.js';

const serverKeypair = Keypair.random();
const agentKeypair = Keypair.random();
const tmp = mkdtempSync(join(tmpdir(), 'orbitpay-security-test-'));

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

let server;
let baseUrl;

before(async () => {
  const app = createApp({
    config,
    verifyPayment: async () => ({ status: 'not_found' }),
    ai: {
      async summarizeText() { return 'ok'; },
      async answerQuestion() { return 'ok'; },
      async translateText() { return 'ok'; },
      async sentimentText() { return 'ok'; },
    },
  });
  server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('paid endpoints are rate-limited per IP (429 after 120 requests/minute)', async () => {
  let lastStatus = 0;
  for (let i = 0; i < 121; i += 1) {
    const res = await fetch(`${baseUrl}/api/ask`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'rate limit probe' }),
    });
    lastStatus = res.status;
    await res.text();
    if (i < 120) assert.equal(res.status, 402, `request ${i + 1} should be a normal 402`);
  }
  assert.equal(lastStatus, 429);
});

test('oversized JSON bodies are rejected (64 KB cap)', async () => {
  const big = 'x'.repeat(70 * 1024);
  const res = await fetch(`${baseUrl}/api/summarize`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: big }),
  });
  assert.ok(res.status >= 400, `expected a 4xx rejection, got ${res.status}`);
});

test('website renders AI answers and chain data without innerHTML interpolation', () => {
  const html = readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8');
  // AI answer text goes through textContent.
  assert.match(html, /answer-text"\)\.textContent = cleanAnswer\(res\.text\)/);
  // Payment history memos (attacker-influenced chain data) use textContent.
  assert.match(html, /memo\.textContent = p\.memo \? "memo " \+ p\.memo : "payment"/);
  // No innerHTML string interpolation of memo/answer values remains.
  assert.doesNotMatch(html, /innerHTML =[^;]*p\.memo/);
  assert.doesNotMatch(html, /innerHTML =[^;]*res\.text/);
  // A restrictive CSP is present. connect-src covers HTTPS because the
  // agent chat talks to the visitor's chosen model router (default Otari)
  // plus Horizon, Friendbot and the keyless answer routes; worker-src
  // allows the agent runtime's sandboxed worker.
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /connect-src 'self' https:/);
  assert.match(html, /worker-src 'self' blob:/);
  assert.match(html, /frame-src 'self'/);
  assert.match(html, /form-action 'none'/);
  // The demo secret is only ever read for local signing/reveal, never fetched.
  assert.doesNotMatch(html, /fetch\([^)]*secret\(\)/);
});
