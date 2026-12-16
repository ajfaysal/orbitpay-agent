// Stellar testnet helpers built on @stellar/stellar-sdk.
// Everything in this project runs on testnet only — no real funds are involved.

import {
  Horizon,
  Keypair,
  TransactionBuilder,
  Operation,
  Asset,
  Memo,
  Networks,
  BASE_FEE,
} from '@stellar/stellar-sdk';

export const TESTNET_PASSPHRASE = Networks.TESTNET;
export const EXPLORER_TX_BASE = 'https://stellar.expert/explorer/testnet/tx';
export const EXPLORER_ACCOUNT_BASE = 'https://stellar.expert/explorer/testnet/account';

const STROOPS_PER_XLM = 10_000_000n;

/** Convert an XLM decimal string (e.g. "0.10") to stroops (bigint). */
export function toStroops(xlm) {
  const [whole, frac = ''] = String(xlm).split('.');
  const fracPadded = (frac + '0000000').slice(0, 7);
  return BigInt(whole || '0') * STROOPS_PER_XLM + BigInt(fracPadded || '0');
}

/** Convert stroops (bigint) back to a plain XLM decimal string. */
export function fromStroops(stroops) {
  const value = BigInt(stroops);
  const whole = value / STROOPS_PER_XLM;
  const frac = (value % STROOPS_PER_XLM).toString().padStart(7, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export function createHorizonServer(horizonUrl) {
  return new Horizon.Server(horizonUrl);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Ask Friendbot to create + fund an account on testnet.
 * Friendbot occasionally rate-limits, so retry a few times with backoff.
 */
export async function fundWithFriendbot(publicKey, friendbotUrl) {
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    try {
      const res = await fetch(`${friendbotUrl}/?addr=${encodeURIComponent(publicKey)}`);
      if (res.ok) return;
      const body = await res.text().catch(() => '');
      // "createAccountAlreadyExist" style responses mean the account is already funded.
      if (body.includes('already') || body.includes('op_already_exists')) return;
      lastError = new Error(`Friendbot HTTP ${res.status}: ${body.slice(0, 200)}`);
    } catch (err) {
      lastError = err;
    }
    await sleep(1500 * attempt);
  }
  throw lastError ?? new Error('Friendbot funding failed');
}

/** Create a fresh keypair and fund it via Friendbot. Returns the Keypair. */
export async function createFundedAccount(friendbotUrl) {
  const keypair = Keypair.random();
  await fundWithFriendbot(keypair.publicKey(), friendbotUrl);
  return keypair;
}

/** Native XLM balance as a decimal string, or null if the account does not exist yet. */
export async function getNativeBalance(horizon, publicKey) {
  try {
    const account = await horizon.loadAccount(publicKey);
    const native = account.balances.find((b) => b.asset_type === 'native');
    return native ? native.balance : '0';
  } catch (err) {
    if (err?.response?.status === 404) return null;
    throw err;
  }
}

/**
 * Send a native XLM payment with a text memo (the invoice id).
 * Returns the transaction hash once Horizon accepts the transaction.
 */
export async function sendPayment(horizon, { sourceKeypair, destination, amountXlm, memo }) {
  const sourceAccount = await horizon.loadAccount(sourceKeypair.publicKey());
  const tx = new TransactionBuilder(sourceAccount, {
    fee: BASE_FEE,
    networkPassphrase: TESTNET_PASSPHRASE,
  })
    .addOperation(
      Operation.payment({
        destination,
        asset: Asset.native(),
        amount: String(amountXlm),
      }),
    )
    .addMemo(Memo.text(memo))
    .setTimeout(120)
    .build();
  tx.sign(sourceKeypair);
  const result = await horizon.submitTransaction(tx);
  return result.hash;
}

/** Fetch a transaction record by hash, or null if Horizon does not know it (yet). */
export async function fetchTransaction(horizon, hash) {
  try {
    return await horizon.transactions().transaction(hash).call();
  } catch (err) {
    if (err?.response?.status === 404) return null;
    throw err;
  }
}

/** Fetch the operations of a transaction. */
export async function fetchOperations(horizon, hash) {
  const page = await horizon.operations().forTransaction(hash).limit(100).call();
  return page.records;
}
