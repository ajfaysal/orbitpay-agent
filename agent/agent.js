// OrbitPay Agent: an autonomous client that buys API calls with XLM.
//
// Flow per call:
//   1. POST the API endpoint with no payment proof.
//   2. The server answers HTTP 402 with an invoice (amount, destination, memo).
//   3. The agent checks its budget rules. If a rule rejects the invoice, it
//      stops and records the rejection — no payment is sent.
//   4. Otherwise it pays on Stellar testnet with the invoice id as memo.
//   5. It retries the request with the transaction hash as proof and records
//      the outcome in its ledger.

import { Keypair } from '@stellar/stellar-sdk';
import { createHorizonServer, sendPayment, EXPLORER_TX_BASE } from '../shared/stellar.js';
import { evaluatePayment } from './budget.js';
import { readLedger, appendEntry, updateEntry, spentTodayStroops } from './ledger.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class OrbitPayAgent {
  /**
   * @param {object} options
   * @param {object} options.config       Project config (see shared/config.js).
   * @param {string} options.apiBaseUrl   Base URL of the paid API server.
   * @param {string[]} [options.allowedDestinations] Defaults to the server account.
   * @param {object} [options.budgetOverride] Per-instance budget override (used by the demo
   *                                          to demonstrate a budget rejection).
   * @param {Function} [options.fetchImpl] Injectable fetch for tests.
   * @param {Function} [options.log]
   */
  constructor({ config, apiBaseUrl, allowedDestinations, budgetOverride, fetchImpl, log }) {
    this.config = config;
    this.apiBaseUrl = apiBaseUrl.replace(/\/$/, '');
    this.horizon = createHorizonServer(config.horizonUrl);
    this.keypair = Keypair.fromSecret(config.agentSecret);
    this.allowedDestinations = allowedDestinations ?? [config.serverPublic];
    this.budget = { ...config.budget, ...(budgetOverride ?? {}) };
    this.fetchImpl = fetchImpl ?? fetch;
    this.log = log ?? (() => {});
  }

  get publicKey() {
    return this.keypair.publicKey();
  }

  async #post(endpoint, payload, paymentTxHash) {
    const headers = { 'content-type': 'application/json' };
    if (paymentTxHash) headers['x-payment-tx'] = paymentTxHash;
    const res = await this.fetchImpl(`${this.apiBaseUrl}${endpoint}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    return { status: res.status, body };
  }

  /**
   * Make one paid API call. Returns a result object describing every stage so
   * callers (demo, dashboard, tests) can show exactly what happened.
   */
  async callPaidApi(endpoint, payload) {
    const first = await this.#post(endpoint, payload);
    if (first.status === 200) {
      return { ok: true, stage: 'served_without_payment', response: first.body };
    }
    if (first.status !== 402 || !first.body.invoice) {
      return {
        ok: false,
        stage: 'unexpected_response',
        status: first.status,
        response: first.body,
      };
    }

    const invoice = first.body.invoice;
    this.log(
      `402 received — invoice ${invoice.id}: ${invoice.amount} XLM to ${invoice.destination}`,
    );

    // Budget gate: the agent never pays an invoice its rules reject.
    const entries = readLedger(this.config.ledgerPath);
    const decision = evaluatePayment({
      amountXlm: invoice.amount,
      destination: invoice.destination,
      spentTodayStroops: spentTodayStroops(entries),
      perCallCapXlm: this.budget.perCallCapXlm,
      dailyBudgetXlm: this.budget.dailyBudgetXlm,
      allowedDestinations: this.allowedDestinations,
    });
    if (!decision.allowed) {
      appendEntry(this.config.ledgerPath, {
        invoiceId: invoice.id,
        endpoint,
        amountXlm: invoice.amount,
        destination: invoice.destination,
        txHash: null,
        status: 'rejected',
        reason: decision.reason,
        timestamp: new Date().toISOString(),
      });
      this.log(`Budget rules rejected the invoice: ${decision.reason}`);
      return { ok: false, stage: 'budget_rejected', reason: decision.reason, invoice };
    }

    // Pay on Stellar testnet; the memo carries the invoice id.
    const txHash = await sendPayment(this.horizon, {
      sourceKeypair: this.keypair,
      destination: invoice.destination,
      amountXlm: invoice.amount,
      memo: invoice.memo,
    });
    appendEntry(this.config.ledgerPath, {
      invoiceId: invoice.id,
      endpoint,
      amountXlm: invoice.amount,
      destination: invoice.destination,
      txHash,
      status: 'paid',
      timestamp: new Date().toISOString(),
    });
    this.log(`Paid ${invoice.amount} XLM — tx ${txHash}`);
    this.log(`Explorer: ${EXPLORER_TX_BASE}/${txHash}`);

    // Retry with proof. Horizon can lag a moment behind submission, so the
    // server may briefly answer "payment_not_found"; retry with backoff.
    let last = null;
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      last = await this.#post(endpoint, payload, txHash);
      if (last.status === 200) {
        updateEntry(this.config.ledgerPath, invoice.id, { status: 'redeemed' });
        return { ok: true, stage: 'served', invoice, txHash, response: last.body };
      }
      if (last.body?.error === 'payment_not_found' || last.body?.error === 'payment_pending') {
        await sleep(2000);
        continue;
      }
      break;
    }

    return {
      ok: false,
      stage: 'redemption_failed',
      invoice,
      txHash,
      status: last?.status,
      response: last?.body,
    };
  }
}
