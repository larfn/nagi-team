import { discardResponse, readBoundedText } from './bounded-response.mjs';

export const FREE_API_PROVIDER_PRESETS = Object.freeze([
  { id: 'modelscope', label: '魔搭社区 ModelScope', baseUrl: 'https://api-inference.modelscope.cn/v1', apiKeyEnv: 'MODELSCOPE_API_KEY', modelId: 'Qwen/Qwen2.5-Coder-32B-Instruct' },
  { id: 'zhipu', label: '智谱 BigModel', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', apiKeyEnv: 'ZHIPU_API_KEY', modelId: 'glm-4-flash' },
  { id: 'groq', label: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', apiKeyEnv: 'GROQ_API_KEY', modelId: 'llama-3.3-70b-versatile' },
  { id: 'openrouter', label: 'OpenRouter :free', baseUrl: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENROUTER_API_KEY', modelId: 'openrouter/free' },
  { id: 'gemini', label: 'Google AI Studio Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', apiKeyEnv: 'GEMINI_API_KEY', modelId: 'gemini-2.5-flash' },
].map(p => Object.freeze({ ...p, enabled: false })));

const presetFor = id => FREE_API_PROVIDER_PRESETS.find(p => p.id === id);

export function isFreeApiRoute(route) {
  const match = /^free-api\/([^/]+)\/(.+)$/.exec(route);
  const preset = match && presetFor(match[1]);
  return Boolean(preset && (match[2] === preset.modelId || match[2].endsWith(':free')));
}

// Only model and enabled are configurable. Credentials and destinations stay paired.
export function normalizeFreeApiProviders(raw) {
  return FREE_API_PROVIDER_PRESETS.map(preset => {
    const item = Array.isArray(raw) ? raw.find(p => p?.id === preset.id) : raw?.[preset.id];
    const provider = { ...preset, enabled: item?.enabled === true };
    if (typeof item?.modelId === 'string' && /^[\w.:/-]+$/.test(item.modelId)) provider.modelId = item.modelId;
    return provider;
  });
}

function readKey(provider, env) {
  const preset = presetFor(provider?.id);
  const raw = preset && env[preset.apiKeyEnv];
  return typeof raw === 'string' ? raw.trim() : '';
}

export function resolveFreeApiKey(providerConfig, env = process.env) {
  const key = readKey(providerConfig, env);
  return { configured: Boolean(key), masked: key ? '••••' + (key.length >= 12 ? key.slice(-4) : '') : '' };
}

export function probeFreeApiProviders(config, env = process.env) {
  return normalizeFreeApiProviders(config?.freeApiProviders).map(provider => {
    const { id, label, enabled, modelId, baseUrl } = provider;
    const { configured, masked } = resolveFreeApiKey(provider, env);
    return { id, label, enabled, configured, maskedKey: masked, modelId, baseUrl };
  });
}

const failure = (errorCategory, errorMessage, http, retryAfter) =>
  ({ ok: false, errorCategory, errorMessage, http, retryAfter, content: '' });

export async function dispatchOpenAiCompat({
  provider, modelId = provider.modelId, prompt, systemPrompt, timeoutMs = 45000, signal, fetchImpl = fetch,
}) {
  const cancelled = () => failure('cancelled', 'API 请求已取消');
  if (signal?.aborted) return cancelled();
  const preset = presetFor(provider?.id);
  const key = readKey(preset, process.env);
  if (!key) return failure('auth', '未配置 API Key');
  try {
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const url = new URL(preset.baseUrl);
    url.pathname = url.pathname.replace(/\/+$/, '') + '/chat/completions';
    const messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: systemPrompt });
    messages.push({ role: 'user', content: prompt });
    const response = await fetchImpl(url.href, {
      method: 'POST', redirect: 'error', signal: requestSignal,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: modelId, messages }),
    });
    if (requestSignal.aborted || !response.ok) {
      await discardResponse(response);
      requestSignal.throwIfAborted();
      const http = response.status;
      const category = { 429: 'rate_limit', 401: 'auth', 403: 'auth', 402: 'quota', 408: 'timeout' }[http] || 'upstream_error';
      return failure(category, 'API 请求失败 HTTP ' + http, http, response.headers?.get?.('retry-after'));
    }
    const data = JSON.parse(await readBoundedText(response, requestSignal));
    requestSignal.throwIfAborted();
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) return failure('upstream_error', 'API 未返回有效文本');
    const tokens = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
    const inputTokens = tokens(data.usage?.prompt_tokens);
    const outputTokens = tokens(data.usage?.completion_tokens);
    const totalTokens = tokens(data.usage?.total_tokens) || inputTokens + outputTokens;
    return { ok: true, content: content.replaceAll(key, '[REDACTED]'), usage: { inputTokens, outputTokens, totalTokens } };
  } catch (err) {
    if (signal?.aborted) return cancelled();
    // Never include transport exceptions or raw response bodies in a ticket.
    if (['TimeoutError', 'AbortError'].includes(err?.name)) return failure('timeout', 'API 请求超时');
    return failure('upstream_error', 'API 连接或响应解析失败');
  }
}
