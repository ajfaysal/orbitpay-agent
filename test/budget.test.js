// Unit tests for the agent budget rules and ledger spend accounting.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePayment } from '../agent/budget.js';
import { spentTodayStroops, budgetStatus } from '../agent/ledger.js';
import { toStroops } from '../shared/stellar.js';

const SERVER = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const OTHER = 'GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBG4';

function decide(overrides = {}) {
  return evaluatePayment({
    amountXlm: '0.10',
    destination: SERVER,
    spentTodayStroops: 0n,
    perCallCapXlm: '0.50',
    dailyBudgetXlm: '5',
    allowedDestinations: [SERVER],
    ...overrides,
  });
}

test('allows a payment inside every rule', () => {
  const result = decide();
  assert.equal(result.allowed, true);
  assert.equal(result.reason, null);
});

test('rejects a destination that is not allowlisted', () => {
  const result = decide({ destination: OTHER });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /allowlist/);
});

test('rejects an amount above the per-call cap', () => {
  const result = decide({ amountXlm: '0.51' });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /per-call cap/);
});

test('allows an amount exactly at the per-call cap', () => {
  assert.equal(decide({ amountXlm: '0.50' }).allowed, true);
});

test('rejects a payment that would exceed the daily budget', () => {
  const result = decide({ spentTodayStroops: toStroops('4.95') });
  assert.equal(result.allowed, false);
  assert.match(result.reason, /daily budget/);
});

test('allows a payment that exactly reaches the daily budget', () => {
  assert.equal(decide({ spentTodayStroops: toStroops('4.90') }).allowed, true);
});

test('rejects zero and negative amounts', () => {
  assert.equal(decide({ amountXlm: '0' }).allowed, false);
});

test('spentTodayStroops counts only paid/redeemed entries from today (UTC)', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  const entries = [
    { status: 'redeemed', amountXlm: '0.10', timestamp: '2026-12-17T01:00:00.000Z' },
    { status: 'paid', amountXlm: '0.05', timestamp: '2026-12-17T02:00:00.000Z' },
    { status: 'rejected', amountXlm: '0.10', timestamp: '2026-12-17T03:00:00.000Z' },
    { status: 'redeemed', amountXlm: '1.00', timestamp: '2026-12-16T23:00:00.000Z' },
  ];
  assert.equal(spentTodayStroops(entries, now), toStroops('0.15'));
});

test('budgetStatus reports spend and remaining budget', () => {
  const now = new Date('2026-12-17T12:00:00Z');
  const entries = [
    { status: 'redeemed', amountXlm: '0.15', timestamp: '2026-12-17T01:00:00.000Z' },
  ];
  const status = budgetStatus(entries, { perCallCapXlm: '0.50', dailyBudgetXlm: '5' }, now);
  assert.equal(status.spentTodayXlm, '0.15');
  assert.equal(status.remainingTodayXlm, '4.85');
});
