// Live Stellar testnet test. Skipped unless ORBITPAY_LIVE_TEST=1 (npm run test:live).
// Creates fresh Friendbot-funded accounts, runs one real paid call end to end,
// and verifies the payment transaction on Horizon.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { OrbitPayAgent } from '../agent/agent.js';
import { createFundedAccount, createHorizonServer, fetchTransaction } from '../shared/stellar.js';

const live = process.env.ORBITPAY_LIVE_TEST === '1';

test('live testnet: agent pays for a summarize call and Horizon confirms it', { skip: !live }, async () => {
  const horizonUrl = 'https://horizon-testnet.stellar.org';
  const friendbotUrl = 'https://friendbot.stellar.org';
  const tmp = mkdtempSync(join(tmpdir(), 'orbitpay-live-'));

  const [agentKp, serverKp] = await Promise.all([
    createFundedAccount(friendbotUrl),
    createFundedAccount(friendbotUrl),
  ]);

  const config = {
    port: 0,
    horizonUrl,
    friendbotUrl,
    agentSecret: agentKp.secret(),
    agentPublic: agentKp.publicKey(),
    serverSecret: serverKp.secret(),
    serverPublic: serverKp.publicKey(),
    prices: { summarize: '0.10', ask: '0.05' },
    budget: { perCallCapXlm: '0.50', dailyBudgetXlm: '5' },
    invoiceTtlMs: 10 * 60 * 1000,
    ledgerPath: join(tmp, 'ledger.json'),
    redemptionsPath: join(tmp, 'redemptions.json'),
  };

  const app = createApp({ config });
  const server = await new Promise((resolve) => {
    const instance = app.listen(0, () => resolve(instance));
  });

  try {
    const agent = new OrbitPayAgent({
      config,
      apiBaseUrl: `http://127.0.0.1:${server.address().port}`,
    });
    const result = await agent.callPaidApi('/api/summarize', {
      text: 'Stellar settles payments in seconds for a fraction of a cent, which suits per-call micropayments by software agents.',
    });
    assert.equal(result.ok, true, `expected served result, got ${JSON.stringify(result)}`);
    assert.ok(result.txHash, 'expected a transaction hash');

    const horizon = createHorizonServer(horizonUrl);
    const tx = await fetchTransaction(horizon, result.txHash);
    assert.equal(tx.successful, true);
    assert.equal(tx.memo, result.invoice.id);
  } finally {
    server.close();
  }
});
