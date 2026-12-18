// Registers OrbitPay's operations with the agent runtime.
// agent-manifest.json loads this module through "actions.module". Only the
// names in "actions.agentTools" become model tools, called website_<name>.
//
// Every action wraps orbitpay-core.js, the same functions the page's own
// controls use, so the assistant and the visible page share one set of
// budget, invoice and verification rules. Operations refuse bad input by
// returning {ok: false, reason} without changing anything; a thrown error
// is reported to the agent as "unknown outcome".
import { getBrowserCore, SERVICE_IDS } from "./orbitpay-core.js";

const core = getBrowserCore();

function serviceField(description) {
  return {
    type: "string",
    enum: SERVICE_IDS.slice(),
    description,
  };
}

function textField(description) {
  return {
    type: "string",
    minLength: 1,
    maxLength: 4000,
    description,
  };
}

function languageField() {
  return {
    type: "string",
    maxLength: 40,
    description: "For translate only: the language to translate into, as the visitor gave it. Defaults to Spanish.",
  };
}

/**
 * Describes OrbitPay's operations as actions the agents can call.
 *
 * The runtime validates arguments against inputSchema before execute runs,
 * and asks the visitor to confirm "irreversible" actions first. The one
 * irreversible action here is pay_for_service: it signs a Stellar testnet
 * payment, which cannot be undone.
 */
class SiteActions {
  /**
   * Register every site action with the runtime.
   *
   * :param actions: The runtime registry facade with a register(definition) method.
   */
  static registerActions(actions) {
    actions.register(SiteActions.walletStateAction());
    actions.register(SiteActions.ensureWalletAction());
    actions.register(SiteActions.quoteServiceAction());
    actions.register(SiteActions.checkBudgetAction());
    actions.register(SiteActions.payForServiceAction());
    actions.register(SiteActions.verifyReceiptAction());
    actions.register(SiteActions.ledgerAction());
  }

  /**
   * Describe the read action that returns the wallet, services and budget.
   *
   * :return: The action definition.
   */
  static walletStateAction() {
    return {
      name: "get_wallet_state",
      description:
        "Read the visitor's OrbitPay testnet wallet state: whether a wallet exists in this browser, its address and balance, the four paid services with their prices in XLM (summarize, ask, translate, sentiment), the per-call cap, today's budget spent and remaining, and today's date. Call it before answering about prices, the wallet or the budget, and again in each turn that needs it: the visitor can also use the page. Succeeds with no wallet yet. Changes nothing.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: SiteActions.walletState,
    };
  }

  static walletState() {
    return core.getWalletState();
  }

  /**
   * Describe the wallet setup write.
   *
   * :return: The action definition.
   */
  static ensureWalletAction() {
    return {
      name: "ensure_wallet",
      description:
        "Make sure the visitor has an OrbitPay testnet wallet in this browser, creating one free and starting Friendbot funding when none exists. Call it only when the visitor asks to set up a wallet, or before a payment when website_get_wallet_state says no wallet exists. Safe to call again: an existing wallet is kept. Returns the wallet address and funding state.",
      effect: "write",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: SiteActions.ensureWallet,
    };
  }

  static ensureWallet() {
    return core.ensureWalletPublic();
  }

  /**
   * Describe the 402 quote: a read that prices a service call.
   *
   * :return: The action definition.
   */
  static quoteServiceAction() {
    return {
      name: "quote_service",
      description:
        "Price one paid service call and return its HTTP 402 quote: amountXlm, totalXlm with the network fee estimate, the destination account, and the budget verdict for that amount. Call it with the service and the exact text the visitor wants worked on, before any payment. It pays nothing and issues no invoice yet. Returns ok false with a reason when the text is missing or too long.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["service", "text"],
        properties: {
          service: serviceField("Service id from website_get_wallet_state: summarize, ask, translate or sentiment."),
          text: textField("The exact text to summarise, answer, translate or analyse, as the visitor gave it."),
          targetLanguage: languageField(),
        },
      },
      execute: SiteActions.quoteService,
    };
  }

  static quoteService(args) {
    return core.quoteService(args);
  }

  /**
   * Describe the budget check: a read that applies the spending rules.
   *
   * :return: The action definition.
   */
  static checkBudgetAction() {
    return {
      name: "check_budget",
      description:
        "Check OrbitPay's budget rules for an amount before it is paid: destination allowlist, per-call cap, and the daily budget. Give amountXlm, such as the amountXlm from website_quote_service. Returns allowed true or false with the reason and the three checks. Changes nothing and sends no transaction. The Budget Guardian uses this; the payment itself checks again before signing.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["amountXlm"],
        properties: {
          amountXlm: {
            type: "string",
            maxLength: 20,
            description: "The XLM amount to test, such as the amountXlm from website_quote_service.",
          },
          service: serviceField("The service the amount is for, when known."),
        },
      },
      execute: SiteActions.checkBudget,
    };
  }

  static checkBudget(args) {
    return core.checkBudget(args || {});
  }

  /**
   * Describe the payment: the one irreversible action.
   *
   * :return: The action definition.
   */
  static payForServiceAction() {
    return {
      name: "pay_for_service",
      description:
        "Pay for one service call on Stellar testnet and unlock its answer. First quote the call with website_quote_service in this turn and check the budget verdict. The browser asks the visitor to confirm before anything is signed; do not ask for confirmation yourself. The site refuses missing or over-long text and any payment the budget rules reject, before signing. On success it returns the verified receipt (transaction hash and explorer link) and the answer. If the answer routes are busy it returns the receipt with answerRetryable true: call this again with the same service and text to retry the answer free.",
      effect: "irreversible",
      timeoutMs: 300000,
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["service", "text"],
        properties: {
          service: serviceField("Service id from website_get_wallet_state: summarize, ask, translate or sentiment."),
          text: textField("The exact text to work on, as the visitor gave it."),
          targetLanguage: languageField(),
        },
      },
      execute: SiteActions.payForService,
    };
  }

  static payForService(args) {
    return core.payForService(args);
  }

  /**
   * Describe receipt verification: a read against Horizon.
   *
   * :return: The action definition.
   */
  static verifyReceiptAction() {
    return {
      name: "verify_receipt",
      description:
        "Verify a Stellar testnet transaction hash against Horizon: the transaction must be successful, its memo must name a live invoice, and it must contain a native XLM payment covering the invoice amount to the service account. A hash that was already redeemed is rejected. Give invoiceId when you have it from a payment receipt or website_get_ledger. Changes nothing and redeems nothing.",
      effect: "read",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        required: ["txHash"],
        properties: {
          txHash: {
            type: "string",
            minLength: 1,
            maxLength: 80,
            description: "The 64-character transaction hash to verify, from a payment receipt or website_get_ledger.",
          },
          invoiceId: {
            type: "string",
            maxLength: 40,
            description: "The invoice the payment was for, when known.",
          },
        },
      },
      execute: SiteActions.verifyReceipt,
    };
  }

  static verifyReceipt(args) {
    return core.verifyReceipt(args);
  }

  /**
   * Describe the ledger read.
   *
   * :return: The action definition.
   */
  static ledgerAction() {
    return {
      name: "get_ledger",
      description:
        "Read this browser's OrbitPay payment ledger: each verified payment with its service, amount, transaction hash and explorer link, plus today's budget spent and remaining. Call it when the visitor asks what they have paid for, or to find a transaction hash to verify. Changes nothing.",
      effect: "read",
      inputSchema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: SiteActions.ledger,
    };
  }

  static ledger() {
    return core.getLedger();
  }
}

// The runtime calls the module's registerActions export.
export const registerActions = SiteActions.registerActions;
export { SiteActions };
