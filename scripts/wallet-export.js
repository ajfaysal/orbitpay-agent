// Export the local testnet wallet keys so the owner can back them up or
// import them into a Stellar wallet app.
//
// These are Stellar *testnet* keys: the accounts hold test XLM with no
// real-world value. Never reuse these keys on mainnet or anywhere else,
// and never share a secret key with anyone — this command only prints
// your own local keys back to you.

import { loadConfig, ensureAccounts } from '../shared/config.js';

const config = loadConfig();
await ensureAccounts(config, () => {});

console.log('OrbitPay Agent — local wallet export (Stellar testnet only)');
console.log('WARNING: testnet keys. The XLM has no real value. Never reuse these keys on mainnet.');
console.log('');
console.log('Agent wallet (spends under budget rules)');
console.log(`  Address : ${config.agentPublic}`);
console.log(`  Secret  : ${config.agentSecret}`);
console.log('');
console.log('Server wallet (receives payments)');
console.log(`  Address : ${config.serverPublic}`);
console.log(`  Secret  : ${config.serverSecret}`);
console.log('');
console.log('Import either secret into a Stellar wallet app (testnet mode) to view or move the test XLM.');
