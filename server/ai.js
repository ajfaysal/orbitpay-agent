// AI backend: free, keyless public inference endpoints, hardened for reliability.
//
// Routes, in failover order:
//   1. OVHcloud AI Endpoints anonymous access (OpenAI-style chat
//      completions), rotating across many chat models. Anonymous quota is
//      limited, and popular models are often rate-limited (429) while
//      quieter ones answer — so the rotation is wide and ordered with
//      less-contended models first.
//   2. Pollinations text endpoint with explicit models (its default model
//      routing is unreliable; named models answer consistently).
//
// Resilience strategy: several ROUNDS over the full route list with
// backoff between rounds. A rate-limited route answers 429 in ~150 ms, so
// a full sweep is cheap; quota refills over seconds, so a later round
// usually succeeds where the first failed. Each attempt has its own
// timeout so a hung route fails over quickly instead of stalling.
//
// Honesty rule: if every route in every round truly fails, callers get an
// AiBackendError and the API answers 502 — the server never fabricates an
// AI response, and the client's payment proof stays redeemable for a retry.

export class AiBackendError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AiBackendError';
  }
}

const OVH_CHAT_URL = 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions';
// Chat-capable models on the anonymous tier, in failover order. Verified
// live 2026-12-17; less-contended models first, popular ones after.
const OVH_MODELS = [
  'qwen3-vl-30b-a3b',
  'Qwen2.5-VL-72B-Instruct',
  'Olala-v1.0-mini-7A1B',
  'Qwen3.8-27B',
  'Olala-v1.0-summarise',
  'nemotron3-nano-30b',
  'gpt-oss-20b',
  'DeepSeek-V4.1-Flash-1017',
  'Qwen3.6-27B',
  'gemma-4-26b-a4b',
  'Meta-Llama-3_3-70B-Instruct',
  'Mistral-Small-3.2-24B-Instruct-2506',
  'Qwen3.5-9B',
  'laguna-xs-2.1',
  'qwen3.6-35b-a3b',
  'gpt-oss-120b',
  'nemotron3-omni-30b',
  'Qwen3.5-397B-A17B',
];
const POLLINATIONS_BASE_URL = 'https://text.pollinations.ai';
const POLLINATIONS_MODELS = ['openai-fast', 'openai'];

// Route health, surfaced on /api/status so operators can see the AI layer is
// alive and which route last answered.
const aiStatus = {
  lastRoute: null,
  lastSuccessAt: null,
  lastAttempts: 0,
  lastError: null,
  totalCalls: 0,
  totalFailures: 0,
};

export function getAiStatus() {
  return { ...aiStatus };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// One route attempt. Returns { text, route } or throws with a short reason.
async function tryOvhModel(model, prompt, fetchImpl, timeoutMs) {
  let res;
  try {
    res = await fetchWithTimeout(
      fetchImpl,
      OVH_CHAT_URL,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.5,
          max_tokens: 512,
        }),
      },
      timeoutMs,
    );
  } catch (err) {
    throw new Error(err?.name === 'AbortError' ? 'timeout' : err.message);
  }
  if (res.status === 429) throw new Error('rate-limited (429)');
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json().catch(() => null);
  const text = data?.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('empty completion');
  return { text, route: `OVH ${model}` };
}

async function tryPollinationsModel(model, prompt, fetchImpl, timeoutMs) {
  let res;
  try {
    res = await fetchWithTimeout(
      fetchImpl,
      `${POLLINATIONS_BASE_URL}/${encodeURIComponent(prompt)}?model=${model}`,
      { headers: { accept: 'text/plain' } },
      timeoutMs,
    );
  } catch (err) {
    throw new Error(err?.name === 'AbortError' ? 'timeout' : err.message);
  }
  const text = (await res.text().catch(() => '')).trim();
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (!text || text.startsWith('{') || text.includes('Free limit reached')) {
    throw new Error('empty or error response');
  }
  return { text, route: `Pollinations ${model}` };
}

function buildRoutes(fetchImpl, timeoutMs) {
  return [
    ...OVH_MODELS.map((model) => ({
      name: `OVH ${model}`,
      run: (prompt) => tryOvhModel(model, prompt, fetchImpl, timeoutMs),
    })),
    ...POLLINATIONS_MODELS.map((model) => ({
      name: `Pollinations ${model}`,
      run: (prompt) => tryPollinationsModel(model, prompt, fetchImpl, timeoutMs),
    })),
  ];
}

/**
 * Ask the AI backends with multi-round failover.
 * Options (injectable for tests): fetchImpl, timeoutMs (per attempt),
 * rounds, retryDelaysMs (sleep before round 2, 3, ...).
 * Returns { text, route, attempts }.
 */
export async function askAiWithMeta(
  prompt,
  {
    fetchImpl = fetch,
    timeoutMs = 15_000,
    rounds = 3,
    retryDelaysMs = [4_000, 12_000],
    routes: routesOverride,
  } = {},
) {
  const routes = routesOverride ?? buildRoutes(fetchImpl, timeoutMs);
  const failures = [];
  let attempts = 0;
  aiStatus.totalCalls += 1;

  for (let round = 1; round <= rounds; round += 1) {
    if (round > 1) {
      const delay = retryDelaysMs[round - 2] ?? retryDelaysMs[retryDelaysMs.length - 1] ?? 5_000;
      await sleep(delay);
    }
    for (const route of routes) {
      attempts += 1;
      try {
        const { text } = await route.run(prompt);
        aiStatus.lastRoute = route.name;
        aiStatus.lastSuccessAt = new Date().toISOString();
        aiStatus.lastAttempts = attempts;
        aiStatus.lastError = null;
        return { text, route: route.name, attempts };
      } catch (err) {
        failures.push(`r${round} ${route.name}: ${err.message}`);
      }
    }
  }

  aiStatus.totalFailures += 1;
  aiStatus.lastAttempts = attempts;
  aiStatus.lastError = failures.slice(-3).join('; ');
  throw new AiBackendError(
    `All free AI routes failed after ${attempts} attempts across ${rounds} rounds. Last failures: ${failures.slice(-6).join('; ')}`,
  );
}

export async function askAi(prompt, deps = {}) {
  const { text } = await askAiWithMeta(prompt, deps);
  return text;
}

export async function summarizeText(text, deps = {}) {
  return askAi(
    `Summarize the following text in 2-3 clear sentences. Reply with the summary only.\n\n${text}`,
    deps,
  );
}

export async function answerQuestion(question, deps = {}) {
  return askAi(`Answer the following question concisely and accurately.\n\n${question}`, deps);
}

export async function translateText(text, targetLanguage, deps = {}) {
  return askAi(
    `Translate the following text into ${targetLanguage}. Reply with the translation only, no explanation.\n\n${text}`,
    deps,
  );
}

export async function sentimentText(text, deps = {}) {
  return askAi(
    `Analyse the sentiment of the following text. Reply with exactly two lines: first line "Sentiment: positive|negative|neutral|mixed", second line a one-sentence justification.\n\n${text}`,
    deps,
  );
}
