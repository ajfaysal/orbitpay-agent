// AI failover tests with mocked routes: retry rounds, backoff injection,
// honest failure when every route is down, and route-health reporting.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { askAiWithMeta, getAiStatus, AiBackendError } from '../server/ai.js';

function route(name, behaviour) {
  return {
    name,
    run: async () => {
      if (behaviour === 'ok') return { text: `answer from ${name}`, route: name };
      throw new Error(behaviour);
    },
  };
}

test('falls over to the next route when the first is rate-limited', async () => {
  const routes = [route('Route A', 'rate-limited (429)'), route('Route B', 'ok')];
  const result = await askAiWithMeta('q', { routes, rounds: 1, retryDelaysMs: [0] });
  assert.equal(result.text, 'answer from Route B');
  assert.equal(result.route, 'Route B');
  assert.equal(result.attempts, 2);
  assert.equal(getAiStatus().lastRoute, 'Route B');
});

test('a later round succeeds after the first round is exhausted', async () => {
  let calls = 0;
  const flaky = {
    name: 'Flaky',
    run: async () => {
      calls += 1;
      if (calls === 1) throw new Error('rate-limited (429)');
      return { text: 'recovered', route: 'Flaky' };
    },
  };
  const result = await askAiWithMeta('q', { routes: [flaky], rounds: 3, retryDelaysMs: [1, 1] });
  assert.equal(result.text, 'recovered');
  assert.equal(result.attempts, 2);
});

test('throws AiBackendError when every route fails in every round', async () => {
  const routes = [route('Down A', 'HTTP 500'), route('Down B', 'timeout')];
  await assert.rejects(
    () => askAiWithMeta('q', { routes, rounds: 2, retryDelaysMs: [1] }),
    (err) => {
      assert.ok(err instanceof AiBackendError);
      assert.match(err.message, /after 4 attempts across 2 rounds/);
      return true;
    },
  );
  const status = getAiStatus();
  assert.equal(status.lastAttempts, 4);
  assert.ok(status.lastError.includes('Down B'));
});

test('per-attempt timeout fails over instead of stalling', async () => {
  const hanging = {
    name: 'Hanging',
    run: (prompt) =>
      new Promise((_, reject) => {
        // Simulate the timeout path the real routes use via AbortController.
        setTimeout(() => reject(new Error('timeout')), 5);
      }),
  };
  const routes = [hanging, route('Fast', 'ok')];
  const result = await askAiWithMeta('q', { routes, rounds: 1, retryDelaysMs: [0] });
  assert.equal(result.route, 'Fast');
});
