// Budget rules for the agent wallet.
//
// These are pure functions on purpose: the agent must be able to explain
// *why* it refused a payment, and the rules must be unit-testable without
// touching the network. All amounts are compared in stroops (integers),
// never floats.

import { toStroops } from '../shared/stellar.js';

/**
 * Decide whether the agent may pay an invoice.
 *
 * @param {object} input
 * @param {string} input.amountXlm        Invoice amount, XLM decimal string.
 * @param {string} input.destination      Stellar account that would receive the payment.
 * @param {bigint} input.spentTodayStroops Total already spent today (UTC).
 * @param {string} input.perCallCapXlm    Maximum allowed for a single call.
 * @param {string} input.dailyBudgetXlm   Maximum allowed per UTC day.
 * @param {string[]} input.allowedDestinations Allowlisted destination accounts.
 * @returns {{ allowed: boolean, reason: string | null }}
 */
export function evaluatePayment({
  amountXlm,
  destination,
  spentTodayStroops,
  perCallCapXlm,
  dailyBudgetXlm,
  allowedDestinations,
}) {
  const amount = toStroops(amountXlm);

  if (amount <= 0n) {
    return { allowed: false, reason: `Invoice amount ${amountXlm} XLM is not positive.` };
  }
  if (!allowedDestinations.includes(destination)) {
    return {
      allowed: false,
      reason: `Destination ${destination} is not on the agent allowlist.`,
    };
  }
  if (amount > toStroops(perCallCapXlm)) {
    return {
      allowed: false,
      reason: `Invoice amount ${amountXlm} XLM exceeds the per-call cap of ${perCallCapXlm} XLM.`,
    };
  }
  if (spentTodayStroops + amount > toStroops(dailyBudgetXlm)) {
    return {
      allowed: false,
      reason: `Paying ${amountXlm} XLM would exceed the daily budget of ${dailyBudgetXlm} XLM.`,
    };
  }
  return { allowed: true, reason: null };
}
