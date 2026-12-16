// The agent's local payment ledger: a JSON file recording every invoice the
// agent paid, rejected, or redeemed. The dashboard reads this file, and the
// budget rules use it to compute today's spend.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { toStroops, fromStroops } from '../shared/stellar.js';

export function readLedger(ledgerPath) {
  if (!existsSync(ledgerPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath, 'utf8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeLedger(ledgerPath, entries) {
  writeFileSync(ledgerPath, JSON.stringify(entries, null, 2));
}

export function appendEntry(ledgerPath, entry) {
  const entries = readLedger(ledgerPath);
  entries.push(entry);
  writeLedger(ledgerPath, entries);
  return entry;
}

export function updateEntry(ledgerPath, invoiceId, patch) {
  const entries = readLedger(ledgerPath);
  const entry = entries.find((e) => e.invoiceId === invoiceId);
  if (entry) {
    Object.assign(entry, patch);
    writeLedger(ledgerPath, entries);
  }
  return entry ?? null;
}

/** Total stroops spent on the UTC day containing `now` (paid or redeemed entries). */
export function spentTodayStroops(entries, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  let total = 0n;
  for (const entry of entries) {
    if (entry.status !== 'paid' && entry.status !== 'redeemed') continue;
    if (!entry.timestamp?.startsWith(day)) continue;
    total += toStroops(entry.amountXlm);
  }
  return total;
}

/** Budget snapshot for display: caps, today's spend, and what remains. */
export function budgetStatus(entries, { perCallCapXlm, dailyBudgetXlm }, now = new Date()) {
  const spent = spentTodayStroops(entries, now);
  const budget = toStroops(dailyBudgetXlm);
  const remaining = budget > spent ? budget - spent : 0n;
  return {
    perCallCapXlm,
    dailyBudgetXlm,
    spentTodayXlm: fromStroops(spent),
    remainingTodayXlm: fromStroops(remaining),
  };
}
