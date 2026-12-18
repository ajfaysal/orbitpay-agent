// Mounts the OrbitPay agent network in the page and drives the visible
// agent experience around it: the live agent graph, the decision log, the
// budget bar and the two proof buttons.
//
// Load with: <script type="module" src="site.js"></script>
// The page needs the mount markup in the "Ask the agent network" section
// (ids: assistant-status, agent-app with its data-ns-slot children).
//
// Payments are confirmed here, not by the model: when the network calls the
// irreversible pay_for_service action, the runtime asks this module first.
// The dialog shows the quote and the budget result from orbitpay-core.js,
// and nothing is signed unless the visitor confirms.
import { getBrowserCore, SERVICES, EXPLORER_TX_BASE } from "./orbitpay-core.js";

const core = getBrowserCore();

export class OrbitPayMount {
  static GREETING =
    "I can buy answers for you from OrbitPay's paid services — summarise, ask, translate, sentiment — " +
    "each priced in testnet XLM, checked against your budget, and confirmed by you before any payment. " +
    "Try a starter goal below, or ask what a call costs.";

  static DIALOGS = {
    pay_for_service: {
      title: "Pay for this service?",
      sentence:
        "OrbitPay will sign one Stellar testnet payment for the quoted service. Testnet XLM has no real-world value, and the payment cannot be undone.",
      confirm: "Pay and get the answer",
      decline: "Don't pay",
    },
  };

  static engine = null;
  static runtimeReview = null;
  static runtimeConsent = null;
  static booted = false;

  /* ---------------- boot ---------------- */

  static async start() {
    // Auto-ensure the testnet wallet without blocking the chat: the
    // keypair exists at once, Friendbot funding completes in the
    // background, and the pay path re-checks the balance before signing.
    core.ensureWalletPublic().catch(() => {});
    OrbitPayMount.wirePage();
    OrbitPayMount.refreshBudget();
    core.onEvent(OrbitPayMount.onCoreEvent);
    const status = document.querySelector("#assistant-status");
    const siteBase = new URL("./", import.meta.url).href;
    try {
      const { boot } = await import("./runtime/index.js");
      const booted = await boot("#agent-app", {
        originUrl: siteBase,
        sandboxWorkerUrl: new URL("runtime/sandbox-worker.js", siteBase).href,
      });
      OrbitPayMount.engine = booted.engine;
      OrbitPayMount.runtimeReview = booted.engine.onActionConfirm;
      booted.engine.onActionConfirm = OrbitPayMount.review;
      OrbitPayMount.runtimeConsent = booted.engine.onConsent;
      booted.engine.onConsent = OrbitPayMount.consent;
      OrbitPayMount.booted = true;
      const needsKey = OrbitPayMount.needsKey(booted.engine);
      if (status) {
        status.textContent = needsKey
          ? "The agent network is loaded. Add your AI provider key in AI model settings to start a chat — the budget proof buttons below work without a key."
          : "Agent network connected. Ask for a service, or tap a starter goal.";
      }
      if (!needsKey) OrbitPayMount.greet();
      OrbitPayMount.log("ok", "Agent network ready", "Payer, Budget Guardian, four paid services and the Receipt Verifier are loaded from this site's published network file.");
      return booted.engine;
    } catch (error) {
      if (status) {
        status.textContent =
          "The agent chat could not load. The page still works: use the proof buttons and the live demo below.";
      }
      console.error("Agent network startup failed", error);
      OrbitPayMount.log("warn", "Agent chat unavailable", "The runtime did not load, so chat is off. Budget checks, quotes and the demo below still run on the same rules.");
      return null;
    }
  }

  static needsKey(engine) {
    return !engine.mockLLM && !engine.publisherFundedLLM && (!engine.byokKey || engine.byokKey === "demo");
  }

  static greet() {
    const first = document.querySelector("#ns-msgs .ns-msg.bot");
    if (first) first.textContent = OrbitPayMount.GREETING;
  }

  /* ---------------- confirmation dialog ---------------- */

  static async review(items) {
    const pageOrigin =
      typeof document !== "undefined" ? new URL(document.URL).origin : items[0]?.origin;
    const ownPay =
      items.length === 1 && items[0].origin === pageOrigin && items[0].action === "pay_for_service";
    if (items.length > 1) {
      for (const item of items) {
        if (item.origin === pageOrigin && item.action === "pay_for_service") {
          throw new Error(
            'Nothing ran. "Pay and get the answer" needs its own confirmation, so ask the assistant to pay on its own.',
          );
        }
      }
    }
    let confirmed;
    if (ownPay) {
      const content = OrbitPayMount.dialogContent(items[0]);
      if (content.refusal) {
        OrbitPayMount.log("refuse", "Refused before signing", content.refusal);
        OrbitPayMount.setGraph("guardian", "refused");
        throw new Error(content.refusal);
      }
      OrbitPayMount.log("decide", "Consent needed", "The visitor is being asked to confirm the payment. Nothing is signed yet.");
      OrbitPayMount.setGraph("payer", "active");
      confirmed = await new Promise((resolve) => OrbitPayMount.openDialog(content, resolve));
      OrbitPayMount.log(
        confirmed ? "ok" : "warn",
        confirmed ? "Visitor confirmed" : "Visitor declined",
        confirmed ? "Confirmation received. The payment can now be signed." : "No payment was signed.",
      );
      if (!confirmed) OrbitPayMount.setGraph("payer", "idle");
    } else {
      confirmed = await OrbitPayMount.runtimeReview(items);
    }
    OrbitPayMount.refocusChat();
    return confirmed;
  }

  static async consent(info) {
    const answer = OrbitPayMount.runtimeConsent(info);
    OrbitPayMount.focusConsentCard();
    const decision = await answer;
    OrbitPayMount.refocusChat();
    return decision;
  }

  static focusConsentCard() {
    const cards = document.querySelectorAll("#ns-msgs .ns-consent");
    const card = cards[cards.length - 1];
    const title = card ? card.querySelector(".ns-consent-title") : null;
    if (!title) return;
    card.setAttribute("role", "group");
    card.setAttribute("aria-label", title.textContent);
    const active = document.activeElement;
    if (active && active !== document.body && !active.closest("#agent-app")) return;
    title.tabIndex = -1;
    title.focus();
  }

  static dialogContent(item) {
    let details = {};
    try {
      details = OrbitPayMount.reviewDetails(item.action, item.arguments) || {};
    } catch (error) {
      console.error("Could not add details to the confirmation dialog", error);
    }
    return {
      ...OrbitPayMount.DIALOGS[item.action],
      details,
      refusal: details.refusal,
      exact: `${item.action} on ${item.origin} (${item.effect})\n${JSON.stringify(item.arguments, null, 2)}`,
    };
  }

  /**
   * Readable dialog details for the payment, from the core's read-only
   * check. When the check refuses, {refusal} stops the dialog opening.
   */
  static reviewDetails(action, args) {
    if (action !== "pay_for_service") return {};
    const check = core.checkPay(args || {});
    if (!check.ok) return { refusal: check.reason };
    const details = { ...check.details };
    if (check.budgetChecks) {
      details["Budget checks"] = check.budgetChecks
        .map((c) => `${c.pass ? "Pass" : "Fail"}: ${c.label}`)
        .join(" · ");
    }
    return details;
  }

  static openDialog(content, resolve) {
    const dialog = document.createElement("dialog");
    dialog.className = "assistant-review orbitpay-review";
    dialog.setAttribute("aria-labelledby", "orbitpay-review-title");

    const heading = document.createElement("h2");
    heading.id = "orbitpay-review-title";
    heading.textContent = content.title;
    heading.tabIndex = -1;
    heading.autofocus = true;

    const sentence = document.createElement("p");
    sentence.textContent = content.sentence;
    dialog.append(heading, sentence);

    const entries = Object.entries(content.details || {}).filter(([k]) => k !== "refusal");
    if (entries.length) {
      const list = document.createElement("dl");
      for (const [label, value] of entries) {
        const term = document.createElement("dt");
        term.textContent = label;
        const description = document.createElement("dd");
        description.textContent = String(value);
        list.append(term, description);
      }
      dialog.append(list);
    }

    const exact = document.createElement("details");
    const exactLabel = document.createElement("summary");
    exactLabel.textContent = "Technical details";
    const exactText = document.createElement("pre");
    exactText.textContent = content.exact;
    exact.append(exactLabel, exactText);
    if (!entries.length) exact.open = true;
    dialog.append(exact);

    const confirmButton = document.createElement("button");
    confirmButton.type = "button";
    confirmButton.className = "orbitpay-confirm";
    confirmButton.textContent = content.confirm;
    confirmButton.addEventListener("click", () => dialog.close("confirm"));

    const declineButton = document.createElement("button");
    declineButton.type = "button";
    declineButton.className = "assistant-decline";
    declineButton.textContent = content.decline;
    declineButton.addEventListener("click", () => dialog.close("decline"));

    dialog.addEventListener("close", () => {
      const confirmed = dialog.returnValue === "confirm";
      dialog.remove();
      resolve(confirmed);
    });
    dialog.append(confirmButton, declineButton);
    document.body.append(dialog);
    dialog.showModal();
  }

  static refocusChat() {
    if (document.activeElement === document.body || document.activeElement === null) {
      const input = document.querySelector("#ns-input");
      if (input) input.focus();
    }
  }

  /* ---------------- page wiring: graph, log, budget, proofs ---------------- */

  static wirePage() {
    document.querySelectorAll("[data-starter-goal]").forEach((button) => {
      button.addEventListener("click", () => OrbitPayMount.sendGoal(button.getAttribute("data-starter-goal")));
    });
    const over = document.querySelector("#proof-over-budget");
    if (over) over.addEventListener("click", () => OrbitPayMount.proveOverBudget());
    const replay = document.querySelector("#proof-replay");
    if (replay) replay.addEventListener("click", () => OrbitPayMount.proveReplay());
    const copy = document.querySelector("#copy-network-url");
    if (copy) copy.addEventListener("click", () => OrbitPayMount.copyNetworkUrl(copy));
    window.addEventListener("orbitpay:wallet-changed", () => OrbitPayMount.refreshBudget());
    OrbitPayMount.setGraph("payer", "idle");
  }

  static sendGoal(text) {
    if (!text) return;
    const input = document.querySelector("#ns-input");
    if (!OrbitPayMount.booted || !input) {
      OrbitPayMount.log("warn", "Chat not ready", "The agent chat is still loading. The proof buttons and the demo below work now.");
      return;
    }
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    OrbitPayMount.log("info", "Goal sent", text);
    OrbitPayMount.setGraph("payer", "active");
    const send = document.querySelector("#ns-send");
    if (send) send.click();
    else input.focus();
  }

  static proveOverBudget() {
    OrbitPayMount.setGraph("payer", "active");
    OrbitPayMount.log("info", "Proof: over-budget request", "Pricing a Summarize call at 2.00 XLM — above the 0.50 XLM per-call cap — and asking the Budget Guardian.");
    const quote = core.quoteService({
      service: "summarize",
      text: "Stellar settles payments in about five seconds for a fraction of a cent.",
      amountOverrideXlm: "2.00",
    });
    if (!quote.ok) {
      OrbitPayMount.log("refuse", "Quote refused", quote.reason);
      return;
    }
    OrbitPayMount.log(
      "decide",
      "402 quote card",
      `${quote.label}: ${quote.amountXlm} XLM to ${quote.destination.slice(0, 6)}…${quote.destination.slice(-4)} · total ${quote.totalXlm} XLM with the fee estimate.`,
    );
    const verdict = core.checkBudget({ amountXlm: quote.amountXlm, service: quote.service });
    OrbitPayMount.setGraph("guardian", verdict.allowed ? "done" : "refused");
    if (verdict.allowed) {
      OrbitPayMount.log("warn", "Budget allowed it", "Unexpected: the rules allowed this amount. No payment was sent by this proof.");
    } else {
      OrbitPayMount.log("refuse", "Refused before signing", `${verdict.reason} No transaction was sent.`);
    }
    OrbitPayMount.refreshBudget();
  }

  static async proveReplay() {
    const ledger = core.getLedger();
    if (!ledger.lastTxHash) {
      OrbitPayMount.log(
        "warn",
        "No payment to replay yet",
        "Make one paid call first — then this button resubmits its transaction hash and the verifier rejects it as already redeemed.",
      );
      return;
    }
    OrbitPayMount.setGraph("verifier", "active");
    OrbitPayMount.log("info", "Proof: replay the last payment", `Resubmitting transaction ${ledger.lastTxHash.slice(0, 12)}… as payment proof again.`);
    const verdict = await core.verifyReceipt({ txHash: ledger.lastTxHash });
    OrbitPayMount.setGraph("verifier", verdict.ok ? "done" : "refused");
    if (verdict.ok) {
      OrbitPayMount.log("warn", "Replay accepted", "Unexpected: Horizon verification passed for a reused hash. Nothing was redeemed by this check.");
    } else {
      OrbitPayMount.log("refuse", "Replay rejected", verdict.reason, verdict.explorerUrl);
    }
  }

  static async copyNetworkUrl(button) {
    const url = new URL("orbitpay_agentic_web", new URL("./", import.meta.url)).href;
    try {
      await navigator.clipboard.writeText(url);
      button.textContent = "Copied";
      setTimeout(() => {
        button.textContent = "Copy network URL";
      }, 1800);
    } catch {
      OrbitPayMount.log("info", "Network URL", url);
    }
  }

  static onCoreEvent(event) {
    const svc = event.service ? SERVICES[event.service] : null;
    switch (event.type) {
      case "quote.created":
        OrbitPayMount.setGraph("service", "active");
        OrbitPayMount.log(
          "decide",
          "402 quote card",
          `${svc ? svc.label : event.service}: ${event.amountXlm} XLM · budget ${event.budgetAllowed ? "allows it" : "refuses it"}.`,
        );
        break;
      case "budget.checked":
        OrbitPayMount.setGraph("guardian", event.allowed ? "done" : "refused");
        OrbitPayMount.log(
          event.allowed ? "ok" : "refuse",
          "Budget Guardian verdict",
          event.allowed
            ? `${event.amountXlm} XLM passes the allowlist, per-call cap and daily budget.`
            : event.reason,
        );
        break;
      case "pay.refused":
        OrbitPayMount.setGraph("guardian", "refused");
        OrbitPayMount.log("refuse", "Refused before signing", `${event.reason} No transaction was sent.`);
        break;
      case "pay.started":
        OrbitPayMount.setGraph("payer", "active");
        OrbitPayMount.log("pay", "Paying", `Signing ${event.amountXlm} XLM for invoice ${event.invoiceId}.`);
        break;
      case "wallet.created":
        OrbitPayMount.log("info", "Wallet created", `A free testnet wallet was created in this browser: ${event.address.slice(0, 6)}…${event.address.slice(-4)}.`);
        break;
      case "wallet.funded":
        OrbitPayMount.log("ok", "Wallet funded", "Friendbot sent free testnet XLM. No card, no signup.");
        OrbitPayMount.refreshBudget();
        break;
      case "pay.submitted":
        OrbitPayMount.setGraph("verifier", "active");
        OrbitPayMount.log("pay", "Payment submitted", "Waiting for Horizon to confirm the transaction.", event.explorerUrl);
        break;
      case "verify.started":
        OrbitPayMount.log("info", "Verifying on Horizon", "Checking: successful transaction · memo matches the invoice · payment covers the price · hash not redeemed before.");
        break;
      case "pay.verified":
        OrbitPayMount.setGraph("verifier", "done");
        OrbitPayMount.log("ok", "Receipt verified", "Horizon confirms the payment. The answer is unlocked.", EXPLORER_TX_BASE + event.txHash);
        OrbitPayMount.refreshBudget();
        break;
      case "answer.done":
        OrbitPayMount.setGraph("service", "done");
        OrbitPayMount.log("ok", "Answer delivered", "The paid service returned its answer with the receipt above.");
        break;
      case "answer.failed":
        OrbitPayMount.log("warn", "Answer routes busy", "The payment is verified and safe. Confirm the same payment again to retry the answer free.");
        break;
      case "replay.rejected":
        OrbitPayMount.setGraph("verifier", "refused");
        OrbitPayMount.log("refuse", "Replay rejected", "That transaction hash was already redeemed. Each payment unlocks exactly one answer.");
        break;
      case "pay.failed":
        OrbitPayMount.setGraph("payer", "refused");
        OrbitPayMount.log("refuse", "Payment did not complete", event.reason);
        break;
      default:
        break;
    }
  }

  static setGraph(node, state) {
    if (typeof document === "undefined") return;
    document.querySelectorAll("[data-graph-node]").forEach((el) => {
      const name = el.getAttribute("data-graph-node");
      if (name === node) {
        el.setAttribute("data-state", state);
      } else if (state === "active" && el.getAttribute("data-state") === "active") {
        el.setAttribute("data-state", "done");
      }
    });
    const status = document.querySelector("#graph-status");
    if (status) {
      const labels = {
        payer: "Payer Agent",
        guardian: "Budget Guardian",
        service: "Service Agent",
        verifier: "Receipt Verifier",
      };
      const states = { idle: "ready", active: "working", done: "done", refused: "refused" };
      status.textContent = `${labels[node] || node}: ${states[state] || state}`;
    }
  }

  static log(kind, title, body, link) {
    if (typeof document === "undefined") return;
    const list = document.querySelector("#agent-log");
    if (!list) return;
    const empty = document.querySelector("#agent-log-empty");
    if (empty) empty.hidden = true;
    const item = document.createElement("li");
    item.className = `agent-log-item ${kind || "info"}`;
    const head = document.createElement("strong");
    head.textContent = title;
    item.append(head);
    if (body) {
      const text = document.createElement("span");
      text.textContent = body;
      item.append(text);
    }
    if (link) {
      const anchor = document.createElement("a");
      anchor.href = link;
      anchor.target = "_blank";
      anchor.rel = "noopener";
      anchor.textContent = "View on Stellar Expert";
      item.append(anchor);
    }
    list.prepend(item);
    while (list.children.length > 30) list.lastElementChild.remove();
  }

  static refreshBudget() {
    if (typeof document === "undefined") return;
    const budget = core.budgetSummary();
    const spentEl = document.querySelector("#agent-budget-spent");
    const leftEl = document.querySelector("#agent-budget-left");
    const fill = document.querySelector("#agent-budget-fill");
    const bar = document.querySelector("#agent-budget-bar");
    if (spentEl) spentEl.textContent = budget.spentTodayXlm;
    if (leftEl) leftEl.textContent = budget.remainingTodayXlm;
    const pct = Math.min(100, (Number(budget.spentTodayXlm) / Number(budget.dailyBudgetXlm)) * 100);
    if (fill) fill.style.width = `${pct}%`;
    if (bar) bar.setAttribute("aria-valuenow", String(Number(budget.spentTodayXlm)));
    const walletEl = document.querySelector("#agent-wallet-line");
    if (walletEl) {
      const address = core.walletAddress();
      walletEl.textContent = address
        ? `Wallet ${address.slice(0, 6)}…${address.slice(-4)} (testnet)`
        : "No wallet yet — one is created free when you confirm a payment";
    }
  }
}

// Boot only in a browser. Node tests import this file for the dialog words.
if (typeof window !== "undefined") {
  await OrbitPayMount.start();
}
