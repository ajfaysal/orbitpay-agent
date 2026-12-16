// AI backend: free, keyless public inference endpoints.
//
// Primary route: OVHcloud AI Endpoints anonymous access (OpenAI-style chat
// completions). Anonymous quota is limited per model, so calls rotate across
// several models and move on when one answers 429. Fallback route: the
// Pollinations text endpoint. If every route fails, callers get an
// AiBackendError and the API answers 502 — the server never fabricates an
// AI response, and the client's payment proof stays redeemable for a retry.

export class AiBackendError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AiBackendError';
  }
}

const OVH_CHAT_URL = 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions';
// Chat-capable models on the anonymous tier, in rotation order.
const OVH_MODELS = [
  'nemotron3-nano-30b',
  'gpt-oss-20b',
  'DeepSeek-V4.1-Flash-1017',
  'Qwen3.6-27B',
  'gemma-4-26b-a4b',
  'Meta-Llama-3_3-70B-Instruct',
  'Mistral-Small-3.2-24B-Instruct-2506',
  'Qwen3.5-9B',
  'laguna-xs-2.1',
  'solaria-3',
];
const POLLINATIONS_BASE_URL = 'https://text.pollinations.ai';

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

async function askOvh(prompt, fetchImpl, timeoutMs) {
  const failures = [];
  for (const model of OVH_MODELS) {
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
      failures.push(`${model}: ${err?.name === 'AbortError' ? 'timeout' : err.message}`);
      continue;
    }
    if (res.status === 429) {
      failures.push(`${model}: rate-limited (429)`);
      await sleep(750);
      continue;
    }
    if (!res.ok) {
      failures.push(`${model}: HTTP ${res.status}`);
      continue;
    }
    const data = await res.json().catch(() => null);
    const text = data?.choices?.[0]?.message?.content?.trim();
    if (text) return text;
    failures.push(`${model}: empty completion`);
  }
  throw new AiBackendError(`OVH route exhausted (${failures.join('; ')})`);
}

async function askPollinations(prompt, fetchImpl, timeoutMs) {
  let res;
  try {
    res = await fetchWithTimeout(
      fetchImpl,
      `${POLLINATIONS_BASE_URL}/${encodeURIComponent(prompt)}`,
      { headers: { accept: 'text/plain' } },
      timeoutMs,
    );
  } catch (err) {
    throw new AiBackendError(
      err?.name === 'AbortError'
        ? `Pollinations timed out after ${timeoutMs} ms.`
        : `Pollinations unreachable: ${err.message}`,
    );
  }
  const text = (await res.text().catch(() => '')).trim();
  if (!res.ok) {
    throw new AiBackendError(`Pollinations answered HTTP ${res.status}. ${text.slice(0, 160)}`);
  }
  if (!text) {
    throw new AiBackendError('Pollinations returned an empty response.');
  }
  return text;
}

export async function askAi(prompt, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  try {
    return await askOvh(prompt, fetchImpl, timeoutMs);
  } catch (ovhError) {
    try {
      return await askPollinations(prompt, fetchImpl, timeoutMs);
    } catch (pollinationsError) {
      throw new AiBackendError(
        `All free AI routes failed. ${ovhError.message} | ${pollinationsError.message}`,
      );
    }
  }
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
