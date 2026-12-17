// Configuration loading and first-run account bootstrap.
//
// No secrets are required to run this project: on first start it creates two
// Stellar *testnet* accounts (one for the agent, one for the paid API server),
// funds them with Friendbot, and stores the keys in a local .env file.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Keypair } from '@stellar/stellar-sdk';
import { createFundedAccount, getNativeBalance, createHorizonServer } from './stellar.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const envPath = resolve(projectRoot, '.env');

function parseEnvFile(path) {
  const values = {};
  if (!existsSync(path)) return values;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    values[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return values;
}

function writeEnvFile(values) {
  const lines = [
    '# OrbitPay Agent local configuration (Stellar testnet only).',
    '# These keys control testnet accounts with no real value. Do not reuse them anywhere else.',
    '',
    ...Object.entries(values).map(([k, v]) => `${k}=${v}`),
    '',
  ];
  writeFileSync(envPath, lines.join('\n'), { mode: 0o600 });
}

export function loadConfig(overrides = {}) {
  const fileEnv = parseEnvFile(envPath);
  const get = (key, fallback) => overrides[key] ?? process.env[key] ?? fileEnv[key] ?? fallback;

  const agentSecret = get('AGENT_SECRET', '');
  const serverSecret = get('SERVER_SECRET', '');

  return {
    projectRoot,
    port: Number(get('PORT', '3000')),
    horizonUrl: get('HORIZON_URL', 'https://horizon-testnet.stellar.org'),
    friendbotUrl: get('FRIENDBOT_URL', 'https://friendbot.stellar.org'),
    agentSecret,
    agentPublic: agentSecret ? Keypair.fromSecret(agentSecret).publicKey() : get('AGENT_PUBLIC', ''),
    serverSecret,
    serverPublic: serverSecret ? Keypair.fromSecret(serverSecret).publicKey() : get('SERVER_PUBLIC', ''),
    prices: {
      summarize: get('PRICE_SUMMARIZE_XLM', '0.10'),
      ask: get('PRICE_ASK_XLM', '0.05'),
      translate: get('PRICE_TRANSLATE_XLM', '0.05'),
      sentiment: get('PRICE_SENTIMENT_XLM', '0.03'),
    },
    budget: {
      perCallCapXlm: get('PER_CALL_CAP_XLM', '0.50'),
      dailyBudgetXlm: get('DAILY_BUDGET_XLM', '5'),
    },
    invoiceTtlMs: Number(get('INVOICE_TTL_MS', String(10 * 60 * 1000))),
    ledgerPath: resolve(projectRoot, get('LEDGER_PATH', 'data/ledger.json')),
    redemptionsPath: resolve(projectRoot, get('REDEMPTIONS_PATH', 'data/redemptions.json')),
  };
}

/**
 * Make sure the agent and server testnet accounts exist and are funded.
 * Creates and persists fresh accounts when keys are missing; tops up via
 * Friendbot if an account exists in config but is not on the ledger yet.
 */
export async function ensureAccounts(config, log = console.log) {
  const horizon = createHorizonServer(config.horizonUrl);
  const fileEnv = parseEnvFile(envPath);
  let changed = false;

  if (!config.agentSecret) {
    log('No agent account configured — creating one on Stellar testnet…');
    const kp = await createFundedAccount(config.friendbotUrl);
    config.agentSecret = kp.secret();
    config.agentPublic = kp.publicKey();
    fileEnv.AGENT_SECRET = config.agentSecret;
    fileEnv.AGENT_PUBLIC = config.agentPublic;
    changed = true;
    log(`Agent account ready: ${config.agentPublic}`);
  } else if ((await getNativeBalance(horizon, config.agentPublic)) === null) {
    log('Agent account not on the ledger yet — funding via Friendbot…');
    const { fundWithFriendbot } = await import('./stellar.js');
    await fundWithFriendbot(config.agentPublic, config.friendbotUrl);
  }

  if (!config.serverSecret) {
    log('No server account configured — creating one on Stellar testnet…');
    const kp = await createFundedAccount(config.friendbotUrl);
    config.serverSecret = kp.secret();
    config.serverPublic = kp.publicKey();
    fileEnv.SERVER_SECRET = config.serverSecret;
    fileEnv.SERVER_PUBLIC = config.serverPublic;
    changed = true;
    log(`Server account ready: ${config.serverPublic}`);
  } else if ((await getNativeBalance(horizon, config.serverPublic)) === null) {
    log('Server account not on the ledger yet — funding via Friendbot…');
    const { fundWithFriendbot } = await import('./stellar.js');
    await fundWithFriendbot(config.serverPublic, config.friendbotUrl);
  }

  if (changed) {
    writeEnvFile(fileEnv);
    log(`Wrote local testnet configuration to .env`);
  }
  return config;
}

export function ensureDataDir(config) {
  mkdirSync(dirname(config.ledgerPath), { recursive: true });
  mkdirSync(dirname(config.redemptionsPath), { recursive: true });
}
