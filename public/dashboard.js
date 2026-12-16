// Dashboard client: polls /api/status and runs paid calls via /api/demo-call.

const $ = (id) => document.getElementById(id);

function shortHash(hash) {
  return hash ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : '—';
}

function renderStatus(status) {
  $('agent-balance').textContent = status.agent.balanceXlm ?? '—';
  $('agent-address').textContent = status.agent.address;
  $('agent-explorer').href = `https://stellar.expert/explorer/testnet/account/${status.agent.address}`;

  $('server-balance').textContent = status.server.balanceXlm ?? '—';
  $('server-address').textContent = status.server.address;
  $('server-explorer').href = `https://stellar.expert/explorer/testnet/account/${status.server.address}`;

  $('price-summarize').textContent = status.prices.summarize;
  $('price-ask').textContent = status.prices.ask;

  $('cap-per-call').textContent = status.budget.perCallCapXlm;
  $('cap-daily').textContent = status.budget.dailyBudgetXlm;
  $('spent-today').textContent = status.budget.spentTodayXlm;
  $('remaining-today').textContent = status.budget.remainingTodayXlm;
  const daily = Number(status.budget.dailyBudgetXlm);
  const spent = Number(status.budget.spentTodayXlm);
  $('budget-bar').style.width = daily > 0 ? `${Math.min(100, (spent / daily) * 100)}%` : '0%';

  const tbody = $('payments-body');
  if (!status.payments.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="hint">No payments yet — run a paid call above.</td></tr>';
    return;
  }
  tbody.innerHTML = status.payments
    .map((p) => {
      const tx = p.explorerUrl
        ? `<a href="${p.explorerUrl}" target="_blank" rel="noopener" class="mono">${shortHash(p.txHash)}</a>`
        : '<span class="hint">no transaction</span>';
      const reason = p.reason ? `<div class="hint">${p.reason}</div>` : '';
      return `<tr>
        <td class="mono">${(p.timestamp ?? '').replace('T', ' ').slice(0, 19)}</td>
        <td class="mono">${p.endpoint}</td>
        <td>${p.amountXlm} XLM</td>
        <td><span class="status ${p.status}">${p.status}</span>${reason}</td>
        <td>${tx}</td>
      </tr>`;
    })
    .join('');
}

async function refresh() {
  try {
    const res = await fetch('/api/status');
    if (res.ok) renderStatus(await res.json());
  } catch {
    // Keep the last rendered state; the next poll retries.
  }
}

async function runPaidCall() {
  const button = $('run-call');
  const statusEl = $('call-status');
  const resultEl = $('call-result');
  button.disabled = true;
  statusEl.textContent = 'Agent is paying on Stellar testnet… (this takes a few seconds)';
  resultEl.hidden = true;
  try {
    const res = await fetch('/api/demo-call', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: '/api/summarize', text: $('demo-text').value }),
    });
    const body = await res.json().catch(() => ({}));
    resultEl.hidden = false;
    if (body.ok) {
      resultEl.innerHTML =
        `<span class="ok">Paid and served.</span>\n\n${body.response.result}\n\n` +
        `Invoice ${body.invoice.id} · ${body.invoice.amount} XLM · ` +
        `<a href="https://stellar.expert/explorer/testnet/tx/${body.txHash}" target="_blank" rel="noopener">transaction ${shortHash(body.txHash)}</a>`;
    } else if (body.stage === 'budget_rejected') {
      resultEl.innerHTML = `<span class="err">Budget rules refused this payment.</span>\n${body.reason}`;
    } else {
      resultEl.innerHTML =
        `<span class="err">Call did not complete (${body.stage ?? res.status}).</span>\n` +
        `${body.response?.detail ?? body.reason ?? 'See payment history below.'}`;
    }
  } catch (err) {
    resultEl.hidden = false;
    resultEl.innerHTML = `<span class="err">Request failed:</span> ${err.message}`;
  } finally {
    button.disabled = false;
    statusEl.textContent = '';
    refresh();
  }
}

$('run-call').addEventListener('click', runPaidCall);
refresh();
setInterval(refresh, 5000);
