// End-to-end proof script.
//
// Runs the complete OrbitPay loop against live Stellar testnet:
//   1. Paid summarize call  (402 -> budget check -> pay -> 200)
//   2. Paid ask call        (402 -> budget check -> pay -> 200)
//   3. Budget rejection     (per-call cap below the price -> agent refuses, no tx)
//   4. Replay protection    (reusing a redeemed tx hash -> 409)
// Prints every transaction hash with its Stellar Expert link and exits
// non-zero if any expectation fails.

import { loadConfig, ensureAccounts, ensureDataDir } from '../shared/config.js';
import { createApp } from '../server/app.js';
import { OrbitPayAgent } from '../agent/agent.js';
import { createHorizonServer, getNativeBalance, EXPLORER_TX_BASE } from '../shared/stellar.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const SAMPLE_TEXT =
  'Micropayments let software buy exactly the computation it needs, one call at a time. ' +
  'Instead of subscriptions and API keys, an autonomous agent can hold a small balance, ' +
  'pay a fraction of a cent per request, and stop the moment its budget rules say no. ' +
  'On a fast, low-fee network like Stellar, each of those payments settles in seconds ' +
  'and leaves a public, verifiable record.';

/** If the AI backend hiccuped after payment, retry the same proof once it recovers. */
async function recoverRedemption(apiBaseUrl, endpoint, payload, txHash, log) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    log(`AI backend was unavailable after payment — retrying proof in 15s (attempt ${attempt}/3)…`);
    await sleep(15_000);
    const res = await fetch(`${apiBaseUrl}${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-payment-tx': txHash },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (res.status === 200) return { ok: true, response: body };
    if (body?.error !== 'ai_backend_unavailable') return { ok: false, status: res.status, response: body };
  }
  return { ok: false, status: 502, response: { error: 'ai_backend_unavailable' } };
}

export async function runDemo({ config, log = console.log } = {}) {
  const apiBaseUrl = `http://127.0.0.1:${config.port}`;
  const horizon = createHorizonServer(config.horizonUrl);
  const results = { paidCalls: [], budgetRejection: null, replay: null, failures: [] };

  const agent = new OrbitPayAgent({ config, apiBaseUrl, log });

  log('');
  log('=== OrbitPay Agent end-to-end demo (Stellar testnet) ===');
  log(`Agent account : ${config.agentPublic}`);
  log(`Server account: ${config.serverPublic}`);
  log(`Agent balance : ${await getNativeBalance(horizon, config.agentPublic)} XLM`);
  log('');

  // 1) Paid summarize call.
  log('--- 1) Paid summarize call (0.10 XLM) ---');
  let summarize = await agent.callPaidApi('/api/summarize', { text: SAMPLE_TEXT });
  if (!summarize.ok && summarize.stage === 'redemption_failed' && summarize.txHash) {
    const recovered = await recoverRedemption(
      apiBaseUrl,
      '/api/summarize',
      { text: SAMPLE_TEXT },
      summarize.txHash,
      log,
    );
    if (recovered.ok) summarize = { ...summarize, ok: true, stage: 'served', response: recovered.response };
  }
  if (summarize.ok) {
    results.paidCalls.push({ endpoint: '/api/summarize', txHash: summarize.txHash });
    log(`AI summary: ${summarize.response.result}`);
  } else {
    results.failures.push(`Summarize flow failed at stage "${summarize.stage}".`);
    log(`FAILED: ${JSON.stringify(summarize.response ?? summarize.reason ?? summarize)}`);
  }
  log('');

  // Give the free AI backend a breather between calls.
  await sleep(8_000);

  // 2) Paid ask call.
  log('--- 2) Paid ask call (0.05 XLM) ---');
  const question = 'In one sentence, why are low transaction fees important for AI agents that pay per API call?';
  let ask = await agent.callPaidApi('/api/ask', { question });
  if (!ask.ok && ask.stage === 'redemption_failed' && ask.txHash) {
    const recovered = await recoverRedemption(apiBaseUrl, '/api/ask', { question }, ask.txHash, log);
    if (recovered.ok) ask = { ...ask, ok: true, stage: 'served', response: recovered.response };
  }
  if (ask.ok) {
    results.paidCalls.push({ endpoint: '/api/ask', txHash: ask.txHash });
    log(`AI answer: ${ask.response.result}`);
  } else {
    results.failures.push(`Ask flow failed at stage "${ask.stage}".`);
    log(`FAILED: ${JSON.stringify(ask.response ?? ask.reason ?? ask)}`);
  }
  log('');

  // 3) Budget rejection: same agent, per-call cap below the summarize price.
  log('--- 3) Budget rejection (per-call cap 0.01 XLM < price 0.10 XLM) ---');
  const strictAgent = new OrbitPayAgent({
    config,
    apiBaseUrl,
    budgetOverride: { perCallCapXlm: '0.01' },
    log,
  });
  const rejected = await strictAgent.callPaidApi('/api/summarize', { text: SAMPLE_TEXT });
  results.budgetRejection = rejected;
  if (rejected.ok === false && rejected.stage === 'budget_rejected') {
    log(`Correctly refused to pay: ${rejected.reason}`);
  } else {
    results.failures.push('Budget rejection demo did not refuse the payment.');
    log(`FAILED: expected budget_rejected, got ${JSON.stringify(rejected)}`);
  }
  log('');

  // 4) Replay protection: present an already-redeemed tx hash again.
  log('--- 4) Replay protection (reuse a redeemed tx hash) ---');
  const redeemedTx = results.paidCalls[0]?.txHash;
  if (redeemedTx) {
    const res = await fetch(`${apiBaseUrl}/api/summarize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-payment-tx': redeemedTx },
      body: JSON.stringify({ text: SAMPLE_TEXT }),
    });
    const body = await res.json().catch(() => ({}));
    results.replay = { status: res.status, body };
    if (res.status === 409 && body.error === 'payment_already_redeemed') {
      log(`Correctly rejected replay with HTTP 409 (${body.error}).`);
    } else {
      results.failures.push(`Replay check expected HTTP 409, got ${res.status}.`);
      log(`FAILED: expected 409, got ${res.status}: ${JSON.stringify(body)}`);
    }
  } else {
    results.failures.push('Replay check skipped: no redeemed transaction available.');
  }
  log('');

  log('=== Demo summary ===');
  for (const call of results.paidCalls) {
    log(`  ${call.endpoint}  tx ${call.txHash}`);
    log(`    ${EXPLORER_TX_BASE}/${call.txHash}`);
  }
  log(`  Agent balance now : ${await getNativeBalance(horizon, config.agentPublic)} XLM`);
  log(`  Server balance now: ${await getNativeBalance(horizon, config.serverPublic)} XLM`);
  if (results.failures.length === 0) {
    log('  All demo expectations passed.');
  } else {
    log(`  FAILURES: ${results.failures.join(' ')}`);
  }
  log('');

  return results;
}

// Standalone: `npm run demo` — starts its own server instance, proves the
// flow, then exits with a status code.
if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig();
  ensureDataDir(config);
  await ensureAccounts(config);
  const app = createApp({ config });
  const server = await new Promise((resolve, reject) => {
    const instance = app.listen(config.port, () => resolve(instance));
    instance.on('error', reject);
  });
  try {
    const results = await runDemo({ config });
    process.exitCode = results.failures.length === 0 ? 0 : 1;
  } catch (err) {
    console.error('Demo crashed:', err);
    process.exitCode = 1;
  } finally {
    server.close();
  }
}
