// Bundle tests for the published agent site. Run with:
//   node --test "docs/tests/*.test.mjs"
// These checks read only this site's own files and modules: the manifest,
// the generated network (when built), the action registry and the
// confirmation dialog details.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { registerActions } from '../site-actions.js';
import { OrbitPayMount } from '../site.js';
import { getBrowserCore, LS_SPENT, toStroops } from '../orbitpay-core.js';

const siteDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(resolve(siteDir, 'agent-manifest.json'), 'utf8'));
const networkPath = resolve(siteDir, 'orbitpay_agentic_web.network.json');
const network = existsSync(networkPath) ? JSON.parse(readFileSync(networkPath, 'utf8')) : null;

function registeredActions() {
  const defs = new Map();
  registerActions({ register: (def) => defs.set(def.name, def) });
  return defs;
}

test('every agentTools name is registered and local-only', () => {
  const defs = registeredActions();
  for (const name of manifest.actions.agentTools) {
    const def = defs.get(name);
    assert.ok(def, `${name} is registered`);
    assert.equal(def.availability, undefined, `${name} is local-only`);
  }
  assert.equal(defs.size, manifest.actions.agentTools.length);
});

test('the read action succeeds with no wallet', async () => {
  const defs = registeredActions();
  const result = await defs.get('get_wallet_state').execute({});
  assert.equal(result.ok, true);
  assert.equal(result.services.length, 4);
  assert.ok(result.today);
});

test('the irreversible pay action carries its effect in the definition', () => {
  const defs = registeredActions();
  assert.equal(defs.get('pay_for_service').effect, 'irreversible');
  const irreversible = [...defs.values()].filter((d) => d.effect === 'irreversible');
  assert.deepEqual(irreversible.map((d) => d.name), ['pay_for_service']);
});

test('dialog details match hand-computed amounts', () => {
  const details = OrbitPayMount.reviewDetails('pay_for_service', {
    service: 'sentiment',
    text: 'This wallet paid for my answer in five seconds — brilliant.',
  });
  assert.equal(details.refusal, undefined);
  assert.equal(details.Price, '0.03 XLM (testnet)');
  assert.equal(details.Total, '0.03001 XLM');
  assert.match(details['Budget after'], /4\.97 XLM of 5 XLM/);
  assert.match(details['Text (first 80 chars)'], /brilliant/);
});

test('a refused payment gives the site reason and opens no dialog', async () => {
  const core = getBrowserCore();
  core._storage.setItem(
    LS_SPENT,
    JSON.stringify({ date: new Date().toISOString().slice(0, 10), stroops: toStroops('4.99').toString() }),
  );
  try {
    await assert.rejects(
      OrbitPayMount.review([
        {
          action: 'pay_for_service',
          origin: 'http://localhost',
          effect: 'irreversible',
          arguments: { service: 'summarize', text: 'Markets moved.' },
        },
      ]),
      /daily budget/,
    );
  } finally {
    core._storage.removeItem(LS_SPENT);
  }
});

test('network file matches the manifest when built', (t) => {
  if (!network) {
    t.skip('orbitpay_agentic_web.network.json not built yet');
    return;
  }
  assert.equal(network.tools[0].name, manifest.networks[0].front_man);
  assert.deepEqual(network.metadata.sample_queries, manifest.networks[0].sample_queries);
  assert.equal(network.llm_config.model_name, 'alibaba/qwen3.8-flash');
  const payer = network.tools.find((tool) => tool.name === 'payer_agent');
  for (const name of manifest.actions.agentTools) {
    assert.ok(payer.tools.includes(`website_${name}`), `payer lists website_${name}`);
  }
});
