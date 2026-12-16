// One-time setup: create + fund the agent and server testnet accounts.
// Safe to run repeatedly — existing accounts are detected and left alone.

import { loadConfig, ensureAccounts, ensureDataDir } from '../shared/config.js';
import { createHorizonServer, getNativeBalance, EXPLORER_ACCOUNT_BASE } from '../shared/stellar.js';

const config = loadConfig();
ensureDataDir(config);
await ensureAccounts(config);

const horizon = createHorizonServer(config.horizonUrl);
const [agentBalance, serverBalance] = await Promise.all([
  getNativeBalance(horizon, config.agentPublic),
  getNativeBalance(horizon, config.serverPublic),
]);

console.log('');
console.log('OrbitPay Agent testnet accounts');
console.log(`  Agent : ${config.agentPublic}  (${agentBalance} XLM)`);
console.log(`          ${EXPLORER_ACCOUNT_BASE}/${config.agentPublic}`);
console.log(`  Server: ${config.serverPublic}  (${serverBalance} XLM)`);
console.log(`          ${EXPLORER_ACCOUNT_BASE}/${config.serverPublic}`);
console.log('');
console.log('Next: npm start   (server + scripted demo + dashboard)');
console.log('  or: npm run demo (end-to-end proof only)');
