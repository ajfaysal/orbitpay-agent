// The x402-style payment gate.
//
// Unpaid requests get HTTP 402 plus an invoice: an amount, the server's
// Stellar account, and a memo carrying the invoice id. A retry that presents
// a transaction hash is verified against Horizon — the transaction must be
// successful, its memo must name a live invoice, and it must contain a native
// XLM payment to the server account covering the invoice amount. Each
// transaction hash can be redeemed exactly once (persisted to a JSON file so
// replays stay rejected across restarts).

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fetchTransaction, fetchOperations, toStroops } from '../shared/stellar.js';

/** Default verifier: checks a payment transaction on Horizon testnet. */
export async function verifyPaymentOnHorizon(horizon, txHash) {
  const tx = await fetchTransaction(horizon, txHash);
  if (!tx) return { status: 'not_found' };
  if (!tx.successful) {
    return { status: 'invalid', detail: 'Transaction was not successful on-chain.' };
  }
  if (tx.memo_type !== 'text' || !tx.memo) {
    return { status: 'invalid', detail: 'Transaction carries no text memo.' };
  }
  const operations = await fetchOperations(horizon, txHash);
  const payments = operations
    .filter((op) => op.type === 'payment' && op.asset_type === 'native')
    .map((op) => ({ to: op.to, amountStroops: toStroops(op.amount) }));
  if (payments.length === 0) {
    return { status: 'invalid', detail: 'Transaction contains no native XLM payment.' };
  }
  return { status: 'ok', memo: tx.memo, payments };
}

export class PaymentGate {
  /**
   * @param {object} options
   * @param {object} options.config
   * @param {object} options.horizon Horizon server instance.
   * @param {Function} [options.verifyPayment] Injectable verifier (tests use a fake).
   */
  constructor({ config, horizon, verifyPayment }) {
    this.config = config;
    this.horizon = horizon;
    this.verifyPayment = verifyPayment ?? ((hash) => verifyPaymentOnHorizon(horizon, hash));
    this.invoices = new Map();
    this.redeemed = this.#loadRedemptions();
  }

  #loadRedemptions() {
    if (!existsSync(this.config.redemptionsPath)) return {};
    try {
      return JSON.parse(readFileSync(this.config.redemptionsPath, 'utf8'));
    } catch {
      return {};
    }
  }

  #saveRedemptions() {
    writeFileSync(this.config.redemptionsPath, JSON.stringify(this.redeemed, null, 2));
  }

  /** Issue a fresh invoice for an endpoint price. Memo ids stay under Stellar's 28-byte limit. */
  issueInvoice(endpoint, priceXlm) {
    const id = `inv_${randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const invoice = {
      id,
      endpoint,
      amount: priceXlm,
      asset: 'XLM',
      destination: this.config.serverPublic,
      memo: id,
      network: 'stellar-testnet',
      // x402-style accepts array so x402-aware clients can interoperate.
      // Additive only: the original invoice fields above stay unchanged.
      accepts: [
        {
          scheme: 'exact',
          network: 'stellar:testnet',
          asset: 'XLM',
          amount: priceXlm,
          payTo: this.config.serverPublic,
          memo: id,
          invoiceId: id,
        },
      ],
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + this.config.invoiceTtlMs).toISOString(),
    };
    this.invoices.set(id, invoice);
    return invoice;
  }

  isRedeemed(txHash) {
    return Boolean(this.redeemed[txHash]);
  }

  markRedeemed(txHash, invoiceId) {
    this.redeemed[txHash] = { invoiceId, redeemedAt: new Date().toISOString() };
    this.#saveRedemptions();
  }

  /**
   * Verify a presented transaction hash against the invoice its memo names.
   * Returns { ok: true, invoice } or { ok: false, status, error, detail?, invoice? }.
   * Does not redeem anything — redemption happens only after the paid work succeeds.
   */
  async checkProof(txHash) {
    if (this.isRedeemed(txHash)) {
      return {
        ok: false,
        status: 409,
        error: 'payment_already_redeemed',
        detail: 'This transaction hash has already been redeemed.',
      };
    }

    const verification = await this.verifyPayment(txHash);
    if (verification.status === 'not_found') {
      return {
        ok: false,
        status: 402,
        error: 'payment_not_found',
        detail: 'Horizon does not know this transaction yet. Retry shortly.',
      };
    }
    if (verification.status !== 'ok') {
      return { ok: false, status: 402, error: 'payment_invalid', detail: verification.detail };
    }

    const invoice = this.invoices.get(verification.memo);
    if (!invoice) {
      return {
        ok: false,
        status: 402,
        error: 'unknown_invoice',
        detail: `Memo "${verification.memo}" does not match any invoice this server issued.`,
      };
    }
    if (Date.now() > Date.parse(invoice.expiresAt)) {
      return {
        ok: false,
        status: 402,
        error: 'invoice_expired',
        detail: 'The invoice expired before payment was redeemed.',
        invoice: this.issueInvoice(invoice.endpoint, invoice.amount),
      };
    }

    const required = toStroops(invoice.amount);
    const covering = verification.payments.find(
      (p) => p.to === invoice.destination && p.amountStroops >= required,
    );
    if (!covering) {
      return {
        ok: false,
        status: 402,
        error: 'payment_invalid',
        detail: `No payment of at least ${invoice.amount} XLM to ${invoice.destination} in this transaction.`,
      };
    }

    return { ok: true, invoice };
  }
}
