// Express application: paid AI endpoints, a status feed for the dashboard,
// and the static dashboard itself.
//
// Paid endpoints follow the x402 pattern:
//   - no X-Payment-Tx header  -> 402 + invoice
//   - X-Payment-Tx: <hash>    -> verify on Horizon, then serve
// A payment is marked redeemed only after the AI work succeeds, so a client
// whose request failed on the AI backend can retry with the same proof.

import express from 'express';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PaymentGate } from './payment-gate.js';
import { summarizeText, answerQuestion, AiBackendError } from './ai.js';
import { createHorizonServer, getNativeBalance, EXPLORER_TX_BASE } from '../shared/stellar.js';
import { readLedger, budgetStatus } from '../agent/ledger.js';
import { OrbitPayAgent } from '../agent/agent.js';

const publicDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'public');

function requireStringField(body, field, maxLength) {
  const value = body?.[field];
  if (typeof value !== 'string' || value.trim().length === 0) {
    return { error: `Field "${field}" must be a non-empty string.` };
  }
  if (value.length > maxLength) {
    return { error: `Field "${field}" must be at most ${maxLength} characters.` };
  }
  return { value };
}

/**
 * Build the Express app. Dependencies are injectable so tests can run the
 * full 402 -> pay -> 200 flow with a fake Horizon verifier and fake AI.
 */
export function createApp({ config, horizon, verifyPayment, ai } = {}) {
  const horizonServer = horizon ?? createHorizonServer(config.horizonUrl);
  const gate = new PaymentGate({ config, horizon: horizonServer, verifyPayment });
  const aiImpl = ai ?? { summarizeText, answerQuestion };

  const app = express();
  app.use(express.json({ limit: '64kb' }));
  app.use(express.static(publicDir));

  async function handlePaid(endpoint, priceXlm, runAi, req, res) {
    const txHash = req.get('x-payment-tx');
    if (!txHash) {
      const invoice = gate.issueInvoice(endpoint, priceXlm);
      return res.status(402).json({ error: 'payment_required', invoice });
    }

    const proof = await gate.checkProof(txHash);
    if (!proof.ok) {
      const body = { error: proof.error, detail: proof.detail };
      if (proof.invoice) body.invoice = proof.invoice;
      return res.status(proof.status).json(body);
    }

    let result;
    try {
      result = await runAi();
    } catch (err) {
      if (err instanceof AiBackendError) {
        // Payment stays unredeemed: the client may retry with the same proof.
        return res.status(502).json({ error: 'ai_backend_unavailable', detail: err.message });
      }
      throw err;
    }

    gate.markRedeemed(txHash, proof.invoice.id);
    return res.json({
      result,
      payment: {
        invoiceId: proof.invoice.id,
        amountXlm: proof.invoice.amount,
        txHash,
        explorerUrl: `${EXPLORER_TX_BASE}/${txHash}`,
      },
    });
  }

  app.post('/api/summarize', async (req, res, next) => {
    try {
      const { value, error } = requireStringField(req.body, 'text', 4000);
      if (error) return res.status(400).json({ error: 'bad_request', detail: error });
      return await handlePaid(
        '/api/summarize',
        config.prices.summarize,
        () => aiImpl.summarizeText(value),
        req,
        res,
      );
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/ask', async (req, res, next) => {
    try {
      const { value, error } = requireStringField(req.body, 'question', 1000);
      if (error) return res.status(400).json({ error: 'bad_request', detail: error });
      return await handlePaid(
        '/api/ask',
        config.prices.ask,
        () => aiImpl.answerQuestion(value),
        req,
        res,
      );
    } catch (err) {
      return next(err);
    }
  });

  // Live status for the dashboard: balances from Horizon, budget + history
  // from the agent's local ledger.
  app.get('/api/status', async (req, res, next) => {
    try {
      const [agentBalance, serverBalance] = await Promise.all([
        getNativeBalance(horizonServer, config.agentPublic),
        getNativeBalance(horizonServer, config.serverPublic),
      ]);
      const entries = readLedger(config.ledgerPath);
      const payments = [...entries].reverse().map((entry) => ({
        ...entry,
        explorerUrl: entry.txHash ? `${EXPLORER_TX_BASE}/${entry.txHash}` : null,
      }));
      res.json({
        network: 'stellar-testnet',
        agent: { address: config.agentPublic, balanceXlm: agentBalance },
        server: { address: config.serverPublic, balanceXlm: serverBalance },
        prices: config.prices,
        budget: budgetStatus(entries, config.budget),
        payments,
      });
    } catch (err) {
      next(err);
    }
  });

  // Demo convenience: run one paid call through the local agent so the
  // dashboard button exercises the exact same code path as the CLI agent.
  app.post('/api/demo-call', async (req, res, next) => {
    try {
      const endpoint = req.body?.endpoint === '/api/ask' ? '/api/ask' : '/api/summarize';
      const payload =
        endpoint === '/api/ask'
          ? { question: String(req.body?.question ?? 'What is Stellar in one sentence?') }
          : {
              text: String(
                req.body?.text ??
                  'Stellar is a public blockchain network built for payments and asset issuance. Transactions settle in a few seconds with fees of a fraction of a cent, which makes the network suitable for micropayments and cross-border transfers.',
              ),
            };
      const agent = new OrbitPayAgent({
        config,
        apiBaseUrl: `http://127.0.0.1:${config.port}`,
      });
      const result = await agent.callPaidApi(endpoint, payload);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.use((err, req, res, next) => {
    console.error('Unhandled server error:', err);
    res.status(500).json({ error: 'internal_error', detail: 'Unexpected server error.' });
  });

  return app;
}
