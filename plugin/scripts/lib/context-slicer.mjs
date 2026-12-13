// Pre-flight Prompt Token/Char Estimator, Structure-Preserving Slicer & Light-Model Escalation.

const LIGHT_FREE_ROUTES = new Set([
  'codebuddy/hy4flash-free',
  'codebuddy/hy4flash',
  'our-free-model/meta/muse-ember-1.1:free',
  'our-free-model/nvidia/nemotron-3.5-lightning:free',
  'our-free-model/nvidia/nemotron-3.5-super-vl:free',
  'our-free-model/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'our-free-model/nvidia/nemotron-3.5-bolt-e4b',
  'our-free-model/nvidia/nemotron-3.5-lightning-30b-a3b',
  'our-free-model/poolside/laguna-xs-2.1',
  'our-free-model/reflection/beam-contributor',
  'our-free-model/stealth/glyph-cluster',
  'our-free-model/minimaxai/minimax-m3.1-flash',
  'minimax/MiniMax-M3',
  'minimax/MiniMax-M3.1-Flash',
]);

const HIGH_CONTEXT_ROUTES = new Set([
  'codebuddy/minimax-m4',
  'codebuddy/kimi-k3.1-pro',
  'codebuddy/step-5',
  'codebuddy/deepseek-v4-pro',
  'codebuddy/glm-5.4',
  'our-free-model/moonshotai/kimi-k3.1-pro',
  'our-free-model/mistralai/mistral-large-4-1t-a52b',
  'our-free-model/nvidia/nemotron-3-ultra-550b-a55b',
  'our-free-model/nvidia/nemotron-3-ultra-550b-a55b:free',
  'codex/gpt-6.2-sol',
  'codex/gpt-6.1-sol',
  'codex/gpt-6.1-terra',
  'codex/gpt-6.2-astra',
]);

export function createDefaultContextPolicy() {
  return {
    enabled: true,
    lightCharThreshold: 32000,
    sliceTargetChars: 24000,
    strategy: 'auto', // 'auto' | 'slice' | 'skip-light' | 'warn-only'
  };
}

export function isLightFreeRoute(routeId) {
  const id = String(routeId || '');
  return LIGHT_FREE_ROUTES.has(id) || LIGHT_FREE_ROUTES.has(`codebuddy/${id}`) || LIGHT_FREE_ROUTES.has(`our-free-model/${id}`);
}

export function isHighContextRoute(routeId) {
  const id = String(routeId || '');
  return HIGH_CONTEXT_ROUTES.has(id) || HIGH_CONTEXT_ROUTES.has(`codebuddy/${id}`) || HIGH_CONTEXT_ROUTES.has(`our-free-model/${id}`);
}

export function estimatePromptMetrics(text) {
  const s = String(text ?? '');
  const chars = s.length;
  const lines = s ? s.split(/\r?\n/).length : 0;
  // CJK chars average ~1.5 chars/token; ASCII/code averages ~4 chars/token.
  const cjkCount = (s.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const otherCount = Math.max(0, chars - cjkCount);
  const estimatedTokens = Math.ceil(cjkCount / 1.5 + otherCount / 4);
  return { chars, lines, cjkCount, estimatedTokens };
}

export function smartSlicePrompt(text, targetChars = 24000) {
  const s = String(text ?? '');
  const safeTarget = Math.max(2000, Number(targetChars) || 24000);
  if (s.length <= safeTarget) {
    return { text: s, sliced: false, originalChars: s.length, finalChars: s.length };
  }

  const headBudget = Math.floor(safeTarget * 0.55);
  const tailBudget = Math.floor(safeTarget * 0.35);
  const outlineBudget = Math.max(400, safeTarget - headBudget - tailBudget - 300);

  // Align cuts to nearest newline when possible so code/sentences stay clean.
  let headEnd = headBudget;
  const headNl = s.lastIndexOf('\n', headBudget);
  if (headNl > headBudget * 0.75) headEnd = headNl;

  let tailStart = s.length - tailBudget;
  const tailNl = s.indexOf('\n', tailStart);
  if (tailNl !== -1 && tailNl < tailStart + tailBudget * 0.25) tailStart = tailNl + 1;

  const middle = s.slice(headEnd, tailStart);
  const omittedChars = middle.length;

  // Extract structural headings & code declarations from the omitted middle for orientation.
  const outlineLines = [];
  let outlineLen = 0;
  for (const rawLine of middle.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (
      /^#{1,4}\s+\S/.test(trimmed) ||
      /^(?:export\s+)?(?:async\s+)?(?:function|class|interface|type|const\s+\w+\s*=\s*(?:async\s*)?\(|def\s+\w+)/.test(trimmed)
    ) {
      const piece = trimmed.slice(0, 100);
      if (outlineLen + piece.length + 3 > outlineBudget) break;
      outlineLines.push(`- ${piece}`);
      outlineLen += piece.length + 3;
    }
  }

  const metrics = estimatePromptMetrics(s);
  const banner = [
    '',
    `<!-- [Nagi Context Slicer] 原输入共 ${metrics.chars} 字符（约 ${metrics.estimatedTokens} tokens），已为轻量模型保留首尾关键指令并省略中间 ${omittedChars} 字符。不要调用工具补读省略内容，请根据现有上下文作答。 -->`,
    outlineLines.length > 0 ? `<!-- 省略区间结构提纲：\n${outlineLines.join('\n')}\n-->` : '',
    '',
  ]
    .filter(Boolean)
    .join('\n');

  const slicedText = `${s.slice(0, headEnd)}${banner}${s.slice(tailStart)}`;
  return {
    text: slicedText,
    sliced: true,
    originalChars: s.length,
    finalChars: slicedText.length,
    omittedChars,
    outlineCount: outlineLines.length,
  };
}

export function applyContextPolicy({
  prompt,
  routes = [],
  policy = null,
  fallbackEscalateRoute = null,
} = {}) {
  const p = { ...createDefaultContextPolicy(), ...(policy || {}) };
  const metrics = estimatePromptMetrics(prompt);

  if (!p.enabled || metrics.chars <= p.lightCharThreshold || routes.length === 0) {
    return {
      action: 'pass',
      prompt,
      routes: [...routes],
      metrics,
      warning: null,
    };
  }

  const primary = routes[0];
  if (!isLightFreeRoute(primary)) {
    return {
      action: 'pass',
      prompt,
      routes: [...routes],
      metrics,
      warning: null,
    };
  }

  if (p.strategy === 'warn-only') {
    const warning = `输入较长（${metrics.chars} 字符 / 约 ${metrics.estimatedTokens} tokens），超过轻量模型阈值 ${p.lightCharThreshold}，存在超时或截断风险`;
    return { action: 'warned', prompt, routes: [...routes], metrics, warning };
  }

  if (p.strategy === 'slice') {
    const sliced = smartSlicePrompt(prompt, p.sliceTargetChars);
    const warning = `轻量模型输入超限（${metrics.chars} > ${p.lightCharThreshold}），已自动结构化切片至 ${sliced.finalChars} 字符`;
    return { action: 'sliced', prompt: sliced.text, routes: [...routes], metrics, sliceInfo: sliced, warning };
  }

  // 'auto' or 'skip-light': prefer promoting a non-light / high-context route in the chain first.
  const nonLightRoutes = routes.filter((r) => !isLightFreeRoute(r));
  if (nonLightRoutes.length > 0) {
    const promoted = nonLightRoutes.find(isHighContextRoute) || nonLightRoutes[0];
    const reordered = [promoted, ...nonLightRoutes.filter((r) => r !== promoted)];
    const warning = `输入 ${metrics.chars} 字符超出轻量档阈值 ${p.lightCharThreshold}，已自动跳过轻量档并顺延至高上下文模型 ${promoted}`;
    return { action: 'escalated', prompt, routes: reordered, metrics, promotedRoute: promoted, warning };
  }

  if (fallbackEscalateRoute && !isLightFreeRoute(fallbackEscalateRoute)) {
    const warning = `输入 ${metrics.chars} 字符超出轻量档阈值 ${p.lightCharThreshold}，已自动顺延至高上下文兜底模型 ${fallbackEscalateRoute}`;
    return {
      action: 'escalated',
      prompt,
      routes: [fallbackEscalateRoute, ...routes],
      metrics,
      promotedRoute: fallbackEscalateRoute,
      warning,
    };
  }

  // No high-context route available (e.g., locked to free-only direct Kilo) -> smart-slice so call still succeeds!
  if (p.strategy === 'auto') {
    const sliced = smartSlicePrompt(prompt, p.sliceTargetChars);
    const warning = `输入 ${metrics.chars} 字符超限且无可用高上下文模型，已自动结构化切片至 ${sliced.finalChars} 字符`;
    return { action: 'sliced', prompt: sliced.text, routes: [...routes], metrics, sliceInfo: sliced, warning };
  }

  const warning = `输入 ${metrics.chars} 字符超限，但无可顺延高上下文模型，保持原路线执行`;
  return { action: 'warned', prompt, routes: [...routes], metrics, warning };
}
