import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultRedactionPolicy } from './redactor.mjs';
import { createDefaultContextPolicy } from './context-slicer.mjs';
import { createDefaultEnvelopePolicy } from './task-envelope.mjs';
import { withJsonFileLock } from './resilience.mjs';
import { isFreeApiRoute, normalizeFreeApiProviders } from './openai-compat-dispatch.mjs';
import {
  createDefaultRoutingPolicy,
  matchTaskRouteHint,
  normalizeRouteHints,
} from './route-learning.mjs';

export { matchTaskRouteHint };

const __configStoreDir = path.dirname(fileURLToPath(import.meta.url));
export const PLUGIN_VERSION = (() => {
  try {
    const pj = JSON.parse(fs.readFileSync(path.resolve(__configStoreDir, '..', '..', 'plugin.json'), 'utf8'));
    return pj?.version || '2.4.0';
  } catch {
    return '2.4.0';
  }
})();
export const AGENTS_DIR = path.join(process.env.USERPROFILE || os.homedir(), '.agents');
export const DEFAULT_CONFIG_PATH = process.env.NAGI_TEAM_CONFIG_PATH || path.join(AGENTS_DIR, 'team-config.json');
export const DEFAULT_TEAM_MD_PATH = process.env.NAGI_TEAM_MD_PATH || path.join(AGENTS_DIR, 'team.md');
export const DEFAULT_AGENTS_MD_PATH =
  process.env.NAGI_AGENTS_MD_PATH || path.resolve(__configStoreDir, '..', '..', 'rules', 'AGENTS.md');
export const DEFAULT_PROFILES_PATH = process.env.NAGI_PROFILES_PATH || path.join(AGENTS_DIR, 'team-profiles.json');
export const DEFAULT_USAGE_LEDGER_PATH =
  process.env.NAGI_USAGE_LEDGER_PATH ||
  path.join(
    process.env.NAGI_RUNTIME_DIR || path.join(AGENTS_DIR, 'nagi-team-runtime'),
    'usage-ledger.json',
  );

export const TIMEOUT_PRESETS = {
  fast: { label: '快速文本', firstSeconds: 30, idleSeconds: 45, totalSeconds: 150 },
  coding: { label: '常规编码', firstSeconds: 50, idleSeconds: 90, totalSeconds: 360 },
  slow: { label: '慢推理 / 长程', firstSeconds: 75, idleSeconds: 120, totalSeconds: 480 },
};

export function createDefaultQuotaPolicy() {
  return {
    enabled: true,
    dailyCreditsCap: 50,
    weeklyCreditsCap: 200,
    codexMinRemainingPct: 15,
    downgradeTarget: 'free-only', // 'free-only' | 'low-cost'
  };
}

export function normalizeQuotaPolicy(raw) {
  const def = createDefaultQuotaPolicy();
  const src = raw && typeof raw === 'object' ? raw : {};
  const nonNegNum = (v, fallback, max = Infinity) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? Math.min(max, n) : fallback;
  };
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : def.enabled,
    dailyCreditsCap: nonNegNum(src.dailyCreditsCap, def.dailyCreditsCap),
    weeklyCreditsCap: nonNegNum(src.weeklyCreditsCap, def.weeklyCreditsCap),
    codexMinRemainingPct: nonNegNum(src.codexMinRemainingPct, def.codexMinRemainingPct, 100),
    downgradeTarget: src.downgradeTarget === 'low-cost' ? 'low-cost' : 'free-only',
  };
}

export function createDefaultCodexPolicy() {
  return {
    reasoningEffort: 'high', // 'low' | 'medium' | 'high' | 'xhigh' | 'max'
    fastMode: false, // false -> service_tier="default", true -> service_tier="fast"
    firstSeconds: 120,
    idleSeconds: 300,
    totalSeconds: 900,
    maxExtensions: 5,
    strictNoRepeatOnProgress: true,
    dedupeWindowSec: 60,
  };
}

const freeApiChannel = {
  id: 'free-api', label: '第三方免费 API（直连）', enabled: true,
  billing: '第三方免费 API（按环境变量 Key 启用）',
  description: '仅文本，使用各服务商的 HTTPS 接口',
};

function freeApiModel(provider) {
  const id = 'free-api/' + provider.id + '/' + provider.modelId;
  const free = isFreeApiRoute(id);
  return {
    id, channel: 'free-api',
    modelId: provider.modelId, label: provider.label + ' · ' + provider.modelId,
    enabled: true, free, multiplier: free ? 0 : null,
    costTag: free ? '免费·直连' : '第三方API·费用自理', tags: free ? ['免费', '文本'] : ['文本'],
  };
}

function normalizeFreeApiConfig(config) {
  const providers = normalizeFreeApiProviders(config.freeApiProviders);
  const models = config.models || [];
  const next = models.filter(m => m.channel !== 'free-api' && !m.id?.startsWith('free-api/'));
  for (const provider of providers) {
    if (!provider.enabled) continue;
    const model = freeApiModel(provider);
    model.enabled = models.find(m => m.id === model.id)?.enabled !== false;
    next.push(model);
  }
  return {
    ...config, freeApiProviders: providers, models: next,
    channels: { ...config.channels, 'free-api': { ...freeApiChannel, enabled: config.channels?.['free-api']?.enabled !== false } },
  };
}

function omitApiKey(key, value) {
  if (key === 'apiKey' || key === 'apiKeyFile') return undefined;
  if (key === 'freeApiProviders') return normalizeFreeApiProviders(value);
  return value;
}

export const VALID_MASTER_CHANNELS = ['antigravity', 'codex', 'opencode', 'dsh'];
export const VALID_ROI_THRESHOLDS = ['balanced', 'aggressive', 'coarse'];
export const MASTER_CHANNEL_LABELS = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  opencode: 'OpenCode',
  dsh: 'DSH / 免费池',
};

export function normalizeMasterChannel(value) {
  const v = String(value || '').trim().toLowerCase();
  return VALID_MASTER_CHANNELS.includes(v) ? v : 'antigravity';
}

export function normalizeRoiThreshold(value) {
  const v = String(value || '').trim().toLowerCase();
  return VALID_ROI_THRESHOLDS.includes(v) ? v : 'balanced';
}

export function isSameOriginAsMaster(masterChannel, routeId, modelMeta = null) {
  const mc = normalizeMasterChannel(masterChannel);
  if (mc === 'antigravity') return false;
  const rt = String(routeId || '');
  const ch = String(modelMeta?.channel || '');
  if (mc === 'codex') {
    return ch === 'codex' || rt.startsWith('codex/');
  }
  if (mc === 'opencode' || mc === 'dsh') {
    return (
      ch === 'ofm-kilo' ||
      ch === 'ofm-eac' ||
      ch === 'ofm-minimax' ||
      rt.startsWith('our-free-model/') ||
      rt.startsWith('minimax/')
    );
  }
  return false;
}

export function createDefaultConfig() {
  return {
    version: 1,
    revision: 1,
    enabled: true,
    autoDelegate: true,
    draining: false,
    budgetMode: 'all', // 'all' | 'free-only' | 'low-cost'
    masterChannel: 'antigravity', // 'antigravity' | 'codex' | 'opencode' | 'dsh'
    roiThreshold: 'balanced', // 'balanced' | 'aggressive' | 'coarse'
    selfBlock: true,
    activeProfileId: 'sprint-full',
    quotaPolicy: createDefaultQuotaPolicy(),
    codexPolicy: createDefaultCodexPolicy(),
    redactionPolicy: createDefaultRedactionPolicy(),
    contextPolicy: createDefaultContextPolicy(),
    envelopePolicy: createDefaultEnvelopePolicy(),
    routingPolicy: createDefaultRoutingPolicy(),
    updatedAt: new Date().toISOString(),
    freeApiProviders: normalizeFreeApiProviders(),
    channels: {
      'free-api': { ...freeApiChannel },
      codex: {
        id: 'codex',
        label: 'Codex CLI',
        enabled: true,
        billing: 'Codex / ChatGPT 订阅',
        cliVersion: '0.177.0-alpha.2.1',
        description: '高难编码、复杂排错、架构设计与视觉理解主力子 Agent',
      },
      codebuddy: {
        id: 'codebuddy',
        label: 'CodeBuddy CLI',
        enabled: true,
        billing: 'CodeBuddy 中国站积分（含 ×0.00 免费档）',
        cliVersion: '2.190.0',
        description: '主力国产工程与办公模型池，支持纯文本与隔离文件读写',
      },
      'ofm-kilo': {
        id: 'ofm-kilo',
        label: 'DSH OFM · Kilo 免费池',
        enabled: true,
        billing: '免费（本机网关离线时自动直连 Kilo）',
        cliVersion: '3.0.1',
        description: '11 条已实测确认可用的 Kilo 零价子模型',
      },
      'ofm-eac': {
        id: 'ofm-eac',
        label: 'DSH OFM · EAC 已授权池',
        enabled: true,
        billing: '授权免费（需本机 OFM 网关在线）',
        cliVersion: '3.0.1',
        description: '13 条已实测确认可用的 EAC 高速子模型',
      },
      'ofm-minimax': {
        id: 'ofm-minimax',
        label: 'DSH OFM · MiniMax Code',
        enabled: true,
        billing: 'MiniMax 账号（需本机 OFM 网关在线）',
        cliVersion: '3.0.1',
        description: '2 条已实测确认可用的 MiniMax Code 账号路线',
      },
    },
    models: [
      // Codex (6)
      { id: 'codex/gpt-6.3-astra', channel: 'codex', modelId: 'gpt-6.3-astra', label: 'GPT-6.3-Astra', enabled: true, free: false, multiplier: null, costTag: '订阅·旗舰', tags: ['高难编码', '架构'], latencyHint: '中', notes: '272K，最新旗舰，复杂编码、架构设计与深度检阅最强档', codexPriority: 1 },
      { id: 'codex/gpt-6.2-astra', channel: 'codex', modelId: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', enabled: true, free: false, multiplier: null, costTag: '订阅·强档', tags: ['高难编码', '架构'], latencyHint: '中', notes: '272K，上代复杂编码与专业工作强档', codexPriority: 3 },
      { id: 'codex/gpt-6.2-sol', channel: 'codex', modelId: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', enabled: true, free: false, multiplier: null, costTag: '订阅·主力', tags: ['常规编码', '快速'], latencyHint: '快', notes: '500K，快速主力编码与日常工作' },
      { id: 'codex/gpt-6.1-terra', channel: 'codex', modelId: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', enabled: true, free: false, multiplier: null, costTag: '订阅·视觉', tags: ['视觉', '界面'], latencyHint: '快', notes: '500K，截图、图表与界面理解首选' },
      { id: 'codex/gpt-6-luna', channel: 'codex', modelId: 'gpt-6-luna', label: 'GPT-6-Luna', enabled: true, free: false, multiplier: null, costTag: '订阅·轻量', tags: ['轻量', '快速'], latencyHint: '极快', notes: '272K，轻量代码阅读与快速脚本' },
      { id: 'codex/gpt-6.1-sol', channel: 'codex', modelId: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', enabled: true, free: false, multiplier: null, costTag: '订阅·备用', tags: ['常规编码', '备用'], latencyHint: '快', notes: '500K，上代主力编码备用' },

      // CodeBuddy (13)
      { id: 'codebuddy/hy4flash-free', channel: 'codebuddy', modelId: 'hy4flash-free', label: 'Hy4 Flash (免费)', enabled: true, free: true, multiplier: 0.00, costTag: '×0.00 免费', tags: ['免费', '摘要', '办公'], latencyHint: '快', notes: '简单文本与轻量提取首选，0 积分' },
      { id: 'codebuddy/hy4flash', channel: 'codebuddy', modelId: 'hy4flash', label: 'Hy4 Flash', enabled: true, free: false, multiplier: 0.03, costTag: '×0.03', tags: ['低倍率', '文本'], latencyHint: '快', notes: 'Hy4 Flash 付费备用' },
      { id: 'codebuddy/glm-5.3-flash', channel: 'codebuddy', modelId: 'glm-5.3-flash', label: 'GLM-5.3-Flash', enabled: true, free: false, multiplier: 0.08, costTag: '×0.08', tags: ['视觉', '低倍率'], latencyHint: '快', notes: '低成本读图与初筛' },
      { id: 'codebuddy/minimax-m3.1-flash', channel: 'codebuddy', modelId: 'minimax-m3.1-flash', label: 'MiniMax-M3.1-Flash', enabled: true, free: false, multiplier: 0.08, costTag: '×0.08', tags: ['办公', '低倍率'], latencyHint: '快', notes: '轻量办公与初稿备用' },
      { id: 'codebuddy/deepseek-v4.1-flash', channel: 'codebuddy', modelId: 'deepseek-v4.1-flash', label: 'DeepSeek-V4.1-Flash', enabled: true, free: false, multiplier: 0.11, costTag: '×0.11', tags: ['工程', '低倍率'], latencyHint: '快', notes: '常规工程、改码与测试设计主力' },
      { id: 'codebuddy/mimo-v2.6-pro', channel: 'codebuddy', modelId: 'mimo-v2.6-pro', label: 'MiMo-V2.6-Pro', enabled: true, free: false, multiplier: 0.13, costTag: '×0.13', tags: ['推理', '分析'], latencyHint: '快', notes: '多约束分析与方案拆解性价比主力' },
      { id: 'codebuddy/hy4std', channel: 'codebuddy', modelId: 'hy4std', label: 'Hy4 Std', enabled: true, free: false, multiplier: 0.29, costTag: '×0.29', tags: ['办公', '中文'], latencyHint: '中', notes: '中文办公综合候选' },
      { id: 'codebuddy/step-5', channel: 'codebuddy', modelId: 'step-5', label: 'Step-5', enabled: true, free: false, multiplier: 0.33, costTag: '×0.33', tags: ['高难编码', '多文件'], latencyHint: '中', notes: 'CodeBuddy 复杂代码首选' },
      { id: 'codebuddy/minimax-m4', channel: 'codebuddy', modelId: 'minimax-m4', label: 'MiniMax-M4', enabled: true, free: false, multiplier: 0.35, costTag: '×0.35', tags: ['长文档', '办公', '编码'], latencyHint: '中', notes: '复杂办公、长文档综合与跨文件编码' },
      { id: 'codebuddy/deepseek-v4-pro', channel: 'codebuddy', modelId: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro', enabled: true, free: false, multiplier: 0.51, costTag: '×0.51', tags: ['推理', '长上下文'], latencyHint: '中', notes: '复杂文本推理按需升级' },
      { id: 'codebuddy/glm-5.3', channel: 'codebuddy', modelId: 'glm-5.3', label: 'GLM-5.3', enabled: true, free: false, multiplier: 0.69, costTag: '×0.69', tags: ['工程', '备用'], latencyHint: '中', notes: 'GLM-5.4 同类备用' },
      { id: 'codebuddy/glm-5.4', channel: 'codebuddy', modelId: 'glm-5.4', label: 'GLM-5.4', enabled: true, free: false, multiplier: 0.69, costTag: '×0.69', tags: ['高难', '第二意见'], latencyHint: '中', notes: '高难工程、专业分析与按需二审' },
      { id: 'codebuddy/kimi-k3.1-pro', channel: 'codebuddy', modelId: 'kimi-k3.1-pro', label: 'Kimi-K3.1-Pro', enabled: true, free: false, multiplier: 0.97, costTag: '×0.97', tags: ['长程', '前端'], latencyHint: '中', notes: '长程规划与复杂文档升级档' },

      // DSH OFM · Kilo confirmed (11)
      { id: 'our-free-model/meta/muse-ember-1.1:free', channel: 'ofm-kilo', modelId: 'meta/muse-ember-1.1:free', label: 'Muse Ember 1.1', enabled: true, free: true, multiplier: 0, costTag: '免费·直连', tags: ['免费', '快'], latencyHint: '1.45s', notes: 'Kilo 通用短文本默认首选' },
      { id: 'our-free-model/nvidia/nemotron-3.5-lightning:free', channel: 'ofm-kilo', modelId: 'nvidia/nemotron-3.5-lightning:free', label: 'Nemotron 3.5 Lightning', enabled: true, free: true, multiplier: 0, costTag: '免费·直连', tags: ['免费', '摘要'], latencyHint: '2.85s', notes: '高稳定摘要与提取免费主力' },
      { id: 'our-free-model/nvidia/nemotron-3.5-super-vl:free', channel: 'ofm-kilo', modelId: 'nvidia/nemotron-3.5-super-vl:free', label: 'Nemotron 3.5 Super VL', enabled: true, free: true, multiplier: 0, costTag: '免费·直连', tags: ['免费', '视觉'], latencyHint: '0.97s', notes: '极速文本与视觉初读' },
      { id: 'our-free-model/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', channel: 'ofm-kilo', modelId: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', label: 'Nemotron 3 Nano Omni', enabled: true, free: true, multiplier: 0, costTag: '免费·直连', tags: ['免费', '推理'], latencyHint: '1.66s', notes: '快速轻量推理' },
      { id: 'our-free-model/reflection/beam-contributor', channel: 'ofm-kilo', modelId: 'reflection/beam-contributor', label: 'Beam Contributor', enabled: true, free: true, multiplier: 0, costTag: '免费·非敏感', tags: ['免费', '编码'], latencyHint: '1.38s', notes: '快速轻量编码（仅非敏感材料）' },
      { id: 'our-free-model/stealth/glyph-cluster', channel: 'ofm-kilo', modelId: 'stealth/glyph-cluster', label: 'Glyph Cluster', enabled: true, free: true, multiplier: 0, costTag: '免费·直连', tags: ['免费', '探索'], latencyHint: '1.59s', notes: '快速低风险文本探索' },
      { id: 'our-free-model/recursive/flint-v1.1:free', channel: 'ofm-kilo', modelId: 'recursive/flint-v1.1:free', label: 'Flint v1.1', enabled: true, free: true, multiplier: 0, costTag: '免费·代码', tags: ['免费', '编码'], latencyHint: '28.6s', notes: '免费小缺陷修复与测试草拟' },
      { id: 'our-free-model/nvidia/nemotron-3-ultra-550b-a55b:free', channel: 'ofm-kilo', modelId: 'nvidia/nemotron-3-ultra-550b-a55b:free', label: 'Nemotron 3 Ultra 550B', enabled: true, free: true, multiplier: 0, costTag: '免费·慢推理', tags: ['免费', '慢模型'], latencyHint: '45.5s', notes: '复杂推理慢模型，需延长首输出窗口' },
      { id: 'our-free-model/kilo-auto/free', channel: 'ofm-kilo', modelId: 'kilo-auto/free', label: 'Kilo Auto Free', enabled: true, free: true, multiplier: 0, costTag: '免费·动态', tags: ['免费', '动态'], latencyHint: '6.33s', notes: '动态免费路由' },
      { id: 'our-free-model/openrouter/free', channel: 'ofm-kilo', modelId: 'openrouter/free', label: 'OpenRouter Free', enabled: true, free: true, multiplier: 0, costTag: '免费·动态', tags: ['免费', '动态'], latencyHint: '44.2s', notes: '慢速动态兜底路由' },
      { id: 'our-free-model/scaledown/toolcall:free', channel: 'ofm-kilo', modelId: 'scaledown/toolcall:free', label: 'ScaleDown Toolcall', enabled: true, free: true, multiplier: 0, costTag: '免费·工具', tags: ['专项', '工具'], latencyHint: '44.4s', notes: '仅用于工具函数选择' },

      // DSH OFM · EAC confirmed (13)
      { id: 'our-free-model/poolside/laguna-xs-2.1', channel: 'ofm-eac', modelId: 'poolside/laguna-xs-2.1', label: 'Laguna XS 2.1', enabled: true, free: true, multiplier: 0, costTag: 'EAC 免费', tags: ['编码', '极快'], latencyHint: '0.63s', notes: '极速轻量编码与仓库定位' },
      { id: 'our-free-model/minimaxai/minimax-m3.1-flash', channel: 'ofm-eac', modelId: 'minimaxai/minimax-m3.1-flash', label: 'MiniMax M3.1 Flash (EAC)', enabled: true, free: true, multiplier: 0, costTag: 'EAC 免费', tags: ['办公', '快'], latencyHint: '1.20s', notes: '快速办公整理与短文本' },
      { id: 'our-free-model/nvidia/nemotron-3.5-lightning-30b-a3b', channel: 'ofm-eac', modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b', label: 'Nemotron 3.5 Lightning (EAC)', enabled: true, free: true, multiplier: 0, costTag: 'EAC 免费', tags: ['摘要', '快'], latencyHint: '1.61s', notes: '高频摘要与常规评审' },
      { id: 'our-free-model/nvidia/nemotron-3.5-super-vl-120b-a12b', channel: 'ofm-eac', modelId: 'nvidia/nemotron-3.5-super-vl-120b-a12b', label: 'Nemotron 3.5 Super VL (EAC)', enabled: true, free: true, multiplier: 0, costTag: 'EAC 免费', tags: ['视觉', '快'], latencyHint: '1.72s', notes: '图表/视觉与文本' },
      { id: 'our-free-model/mistralai/mistral-large-4-1t-a52b', channel: 'ofm-eac', modelId: 'mistralai/mistral-large-4-1t-a52b', label: 'Mistral Large 4', enabled: true, free: true, multiplier: 0, costTag: 'EAC 免费', tags: ['分析', '多语言'], latencyHint: '2.95s', notes: '多语言综合与长材料分析免费主力' },
      { id: 'our-free-model/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', channel: 'ofm-eac', modelId: 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', label: 'Nemotron 3 Nano Omni (EAC)', enabled: true, free: true, multiplier: 0, costTag: 'EAC 免费', tags: ['推理'], latencyHint: '4.04s', notes: '轻量推理' },
      { id: 'our-free-model/stepfun-ai/step-5-preview', channel: 'ofm-eac', modelId: 'stepfun-ai/step-5-preview', label: 'Step-5 Preview (EAC)', enabled: true, free: true, multiplier: 0, costTag: 'EAC 免费', tags: ['编码', '流程'], latencyHint: '5.99s', notes: '软件工程与流程规划免费候选' },
      { id: 'our-free-model/nvidia/nemotron-3.5-bolt-e4b', channel: 'ofm-eac', modelId: 'nvidia/nemotron-3.5-bolt-e4b', label: 'Nemotron 3.5 Bolt', enabled: true, free: true, multiplier: 0, costTag: 'EAC 免费', tags: ['分类', '轻量'], latencyHint: '6.63s', notes: '轻量分类与边缘任务' },
      { id: 'our-free-model/nvidia/nemotron-3-ultra-550b-a55b', channel: 'ofm-eac', modelId: 'nvidia/nemotron-3-ultra-550b-a55b', label: 'Nemotron 3 Ultra 550B (EAC)', enabled: true, free: true, multiplier: 0, costTag: 'EAC 免费', tags: ['复杂推理'], latencyHint: '8.16s', notes: '复杂推理与方案比较（比 Kilo 更快）' },
      { id: 'our-free-model/thinkingmachines/inkling-2-small', channel: 'ofm-eac', modelId: 'thinkingmachines/inkling-2-small', label: 'Inkling 2 Small', enabled: true, free: true, multiplier: 0, costTag: 'EAC 免费', tags: ['前端', '视觉编码'], latencyHint: '10.7s', notes: '视觉编码与交互页面对照' },
      { id: 'our-free-model/moonshotai/kimi-k3.1-pro', channel: 'ofm-eac', modelId: 'moonshotai/kimi-k3.1-pro', label: 'Kimi K3.1 Pro (EAC)', enabled: true, free: true, multiplier: 0, costTag: 'EAC 免费', tags: ['长程', '复杂交付'], latencyHint: '18.2s', notes: '长程编码与复杂交付免费候选' },
      { id: 'our-free-model/nvidia/riva-translate-4b-instruct-v2', channel: 'ofm-eac', modelId: 'nvidia/riva-translate-4b-instruct-v2', label: 'Riva Translate 4B', enabled: true, free: true, multiplier: 0, costTag: 'EAC 专项', tags: ['专项', '翻译'], latencyHint: '10.4s', notes: '专项翻译' },
      { id: 'our-free-model/nvidia/llama-3.1-nemotron-safety-guard-8b-v3', channel: 'ofm-eac', modelId: 'nvidia/llama-3.1-nemotron-safety-guard-8b-v3', label: 'Nemotron Safety Guard', enabled: true, free: true, multiplier: 0, costTag: 'EAC 专项', tags: ['专项', '安全'], latencyHint: '2.21s', notes: '安全分类 JSON 专项' },

      // DSH OFM · MiniMax Code confirmed (2)
      { id: 'minimax/MiniMax-M3.1-Flash', channel: 'ofm-minimax', modelId: 'MiniMax-M3.1-Flash', label: 'MiniMax M3.1 Flash (账号)', enabled: true, free: true, multiplier: 0, costTag: 'MiniMax 账号', tags: ['办公', '快'], latencyHint: '2.93s', notes: 'MiniMax Code 账号首选' },
      { id: 'minimax/MiniMax-M3', channel: 'ofm-minimax', modelId: 'MiniMax-M3', label: 'MiniMax M3 (账号)', enabled: true, free: true, multiplier: 0, costTag: 'MiniMax 账号', tags: ['办公', '备用'], latencyHint: '1.22s', notes: 'MiniMax Code 账号快速备用' },
    ],
    tasks: [
      {
        id: 'light-text',
        name: '摘要、简单提取、短翻译、轻量阅读',
        description: '零费用优先；OFM 网关离线时自动直连 Kilo',
        budgetPolicy: 'free-only',
        isCore: false,
        routeHints: normalizeRouteHints(null, 'light-text'),
        timeoutPreset: 'fast',
        timeouts: { ...TIMEOUT_PRESETS.fast },
        chain: [
          'codebuddy/hy4flash-free',
          'our-free-model/meta/muse-ember-1.1:free',
          'our-free-model/nvidia/nemotron-3.5-lightning:free',
          'our-free-model/nvidia/nemotron-3.5-super-vl:free',
        ],
      },
      {
        id: 'light-code',
        name: '轻量代码阅读、快速小改、常规脚本',
        description: 'Codex 额度可用时可优先 Luna，否则由 CodeBuddy 起步',
        budgetPolicy: 'inherit',
        isCore: false,
        routeHints: normalizeRouteHints(null, 'light-code'),
        timeoutPreset: 'coding',
        timeouts: { ...TIMEOUT_PRESETS.coding },
        chain: [
          'codex/gpt-6-luna',
          'codebuddy/deepseek-v4.1-flash',
          'codebuddy/mimo-v2.6-pro',
          'our-free-model/recursive/flint-v1.1:free',
        ],
      },
      {
        id: 'standard-code',
        name: '常规编码、局部重构、补测试、跨字段核对',
        description: '日常编码性价比主力链路',
        budgetPolicy: 'inherit',
        isCore: true,
        routeHints: normalizeRouteHints(null, 'standard-code'),
        timeoutPreset: 'coding',
        timeouts: { ...TIMEOUT_PRESETS.coding },
        chain: [
          'codex/gpt-6.2-sol',
          'codex/gpt-6.1-sol',
          'codebuddy/deepseek-v4.1-flash',
          'codebuddy/step-5',
        ],
      },
      {
        id: 'analysis',
        name: '多约束分析、方案拆解与对比',
        description: '兼顾响应速度与推理密度',
        budgetPolicy: 'inherit',
        isCore: false,
        routeHints: normalizeRouteHints(null, 'analysis'),
        timeoutPreset: 'coding',
        timeouts: { ...TIMEOUT_PRESETS.coding },
        chain: [
          'codebuddy/mimo-v2.6-pro',
          'codex/gpt-6.2-sol',
          'codebuddy/minimax-m4',
          'our-free-model/mistralai/mistral-large-4-1t-a52b',
        ],
      },
      {
        id: 'complex-code',
        name: '多文件改动、疑难缺陷定位、复杂重构与架构设计',
        description: '高难工程首选；Codex 停用/无额度时自动从 Step-5 起步',
        budgetPolicy: 'all',
        isCore: true,
        routeHints: normalizeRouteHints(null, 'complex-code'),
        timeoutPreset: 'slow',
        timeouts: { ...TIMEOUT_PRESETS.slow },
        chain: [
          'codex/gpt-6.3-astra',
          'codex/gpt-6.2-astra',
          'codex/gpt-6.2-sol',
          'codebuddy/step-5',
        ],
      },
      {
        id: 'long-doc',
        name: '长文档综合、多材料比对、复杂办公交付',
        description: '长程办公与多材料整合主力',
        budgetPolicy: 'inherit',
        isCore: false,
        routeHints: normalizeRouteHints(null, 'long-doc'),
        timeoutPreset: 'slow',
        timeouts: { ...TIMEOUT_PRESETS.slow },
        chain: [
          'codebuddy/minimax-m4',
          'codebuddy/step-5',
          'codebuddy/kimi-k3.1-pro',
          'our-free-model/moonshotai/kimi-k3.1-pro',
        ],
      },
      {
        id: 'vision',
        name: '看截图、图表、界面理解、图文分析',
        description: '视觉与界面理解优先 Codex Terra，备选免费视觉模型',
        budgetPolicy: 'inherit',
        isCore: false,
        routeHints: normalizeRouteHints(null, 'vision'),
        timeoutPreset: 'coding',
        timeouts: { ...TIMEOUT_PRESETS.coding },
        chain: [
          'codex/gpt-6.1-terra',
          'codex/gpt-6.2-sol',
          'our-free-model/nvidia/nemotron-3.5-super-vl:free',
          'codebuddy/glm-5.3-flash',
        ],
      },
    ],
  };
}

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  const sab = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return;
    } catch {
      if (attempt < 3) {
        try { Atomics.wait(sab, 0, 0, 25 * (attempt + 1)); } catch {}
      }
    }
  }
  try {
    fs.copyFileSync(tmp, filePath);
  } finally {
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

export function loadConfig(configPath = DEFAULT_CONFIG_PATH) {
  const exists = fs.existsSync(configPath);
  if (exists) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw, omitApiKey);
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.models) && Array.isArray(parsed.tasks)) {
        // Backfill v2.2/v2.3/v2.6 fields seamlessly for existing configs.
        if (typeof parsed.revision !== 'number') parsed.revision = 1;
        if (typeof parsed.autoDelegate !== 'boolean') parsed.autoDelegate = true;
        if (typeof parsed.draining !== 'boolean') parsed.draining = false;
        parsed.masterChannel = normalizeMasterChannel(parsed.masterChannel);
        parsed.roiThreshold = normalizeRoiThreshold(parsed.roiThreshold);
        if (typeof parsed.selfBlock !== 'boolean') parsed.selfBlock = true;
        parsed.quotaPolicy = { ...createDefaultQuotaPolicy(), ...(parsed.quotaPolicy || {}) };
        const rawCp = parsed.codexPolicy || {};
        // Smoothly upgrade legacy default 90/180/600/3 timeout windows to v2.4.0 resilient windows
        // without overriding user-customized values.
        const upgradedCp = { ...rawCp };
        // Strictly match legacy default tuples only (preserve custom user settings like 90/180/450/0)
        if (
          rawCp.firstSeconds === 90 &&
          rawCp.idleSeconds === 180 &&
          (rawCp.totalSeconds === 600 || rawCp.totalSeconds === 1200) &&
          (rawCp.maxExtensions === 3 || rawCp.maxExtensions === undefined)
        ) {
          upgradedCp.firstSeconds = 120;
          upgradedCp.idleSeconds = 300;
          upgradedCp.totalSeconds = Math.max(900, Number(rawCp.totalSeconds));
          upgradedCp.maxExtensions = 5;
        }
        parsed.codexPolicy = { ...createDefaultCodexPolicy(), ...upgradedCp };
        parsed.redactionPolicy = { ...createDefaultRedactionPolicy(), ...(parsed.redactionPolicy || {}) };
        parsed.contextPolicy = { ...createDefaultContextPolicy(), ...(parsed.contextPolicy || {}) };
        parsed.envelopePolicy = { ...createDefaultEnvelopePolicy(), ...(parsed.envelopePolicy || {}) };
        parsed.routingPolicy = { ...createDefaultRoutingPolicy(), ...(parsed.routingPolicy || {}) };
        const coreIds = new Set(['standard-code', 'complex-code']);
        parsed.tasks = parsed.tasks.map((t) => ({
          budgetPolicy: t.id === 'light-text' ? 'free-only' : t.id === 'complex-code' ? 'all' : 'inherit',
          isCore: coreIds.has(t.id),
          ...t,
          routeHints: normalizeRouteHints(t.routeHints, t.id),
        }));
        return normalizeFreeApiConfig(parsed);
      }
    } catch (err) {
      // P0-02: NEVER silently overwrite an existing corrupt config back to enabled=true!
      const safeFallback = createDefaultConfig();
      safeFallback.enabled = false;
      safeFallback.autoDelegate = false;
      safeFallback._configCorrupt = true;
      safeFallback._configError = err?.message || 'JSON parse failed';
      return safeFallback;
    }
    // Existing file has invalid schema -> do NOT overwrite user file
    const safeFallback = createDefaultConfig();
    safeFallback.enabled = false;
    safeFallback.autoDelegate = false;
    safeFallback._configCorrupt = true;
    safeFallback._configError = 'invalid config schema';
    return safeFallback;
  }
  const fresh = createDefaultConfig();
  saveConfig(fresh, { configPath, syncMarkdown: false });
  return fresh;
}

export function computeLedgerSpend(ledger, nowMs = Date.now()) {
  const todayKey = new Date(nowMs).toISOString().slice(0, 10);
  const weekCutoffMs = nowMs - 7 * 24 * 3600 * 1000;
  let dailyCredits = 0;
  let weeklyCredits = 0;

  if (ledger?.dailyCredits && typeof ledger.dailyCredits === 'object') {
    dailyCredits = Number(ledger.dailyCredits[todayKey] || 0);
    for (const [day, val] of Object.entries(ledger.dailyCredits)) {
      const dayMs = Date.parse(`${day}T23:59:59Z`);
      if (!Number.isNaN(dayMs) && dayMs >= weekCutoffMs) {
        weeklyCredits += Number(val || 0);
      }
    }
  } else if (Array.isArray(ledger?.recent)) {
    for (const item of ledger.recent) {
      const c = Number(item.estimatedCredits || 0);
      if (!c) continue;
      const ts = Date.parse(item.at || '');
      if (!Number.isNaN(ts) && ts >= weekCutoffMs) weeklyCredits += c;
      if (String(item.at || '').slice(0, 10) === todayKey) dailyCredits += c;
    }
  }
  return {
    todayKey,
    dailyCredits: Number(dailyCredits.toFixed(4)),
    weeklyCredits: Number(weeklyCredits.toFixed(4)),
  };
}

export function evaluateQuotaPolicy(config, { ledger = null, quotas = null, nowMs = Date.now(), forceTriggered = false } = {}) {
  const policy = { ...createDefaultQuotaPolicy(), ...(config?.quotaPolicy || {}) };
  const spend = computeLedgerSpend(ledger, nowMs);
  const codexRem = quotas?.codex?.primaryWindow?.remainingPercent ?? null;
  const triggers = [];

  if (forceTriggered) {
    triggers.push('试运行模拟：已触达日/周或 Codex 软上限');
  } else if (policy.enabled) {
    if (policy.dailyCreditsCap > 0 && spend.dailyCredits >= policy.dailyCreditsCap) {
      triggers.push(`单日估算消耗 ${spend.dailyCredits} ≥ 阈值 ${policy.dailyCreditsCap} 积分`);
    }
    if (policy.weeklyCreditsCap > 0 && spend.weeklyCredits >= policy.weeklyCreditsCap) {
      triggers.push(`7日估算消耗 ${spend.weeklyCredits} ≥ 阈值 ${policy.weeklyCreditsCap} 积分`);
    }
    if (
      policy.codexMinRemainingPct > 0 &&
      codexRem != null &&
      config?.channels?.codex?.enabled &&
      codexRem <= policy.codexMinRemainingPct
    ) {
      triggers.push(`Codex 5h 剩余 ${codexRem}% ≤ 保护线 ${policy.codexMinRemainingPct}%`);
    }
  }

  return {
    policy,
    dailyCredits: spend.dailyCredits,
    weeklyCredits: spend.weeklyCredits,
    codexRemainingPct: codexRem,
    downgradeActive: triggers.length > 0,
    downgradeTarget: policy.downgradeTarget === 'low-cost' ? 'low-cost' : 'free-only',
    triggers,
  };
}

export function resolveTaskBudgetMode(config, task, { overrides = {}, quotaState = null } = {}) {
  // Explicit simulation override of global budgetMode takes precedence for "模拟零费用/模拟低倍率" preview;
  // otherwise honor task-level budgetPolicy (which overrides global budgetMode unless 'inherit').
  let baseMode;
  let source = 'global';
  if (overrides.budgetMode) {
    baseMode = overrides.budgetMode;
    source = 'sim-override';
  } else if (task?.budgetPolicy && task.budgetPolicy !== 'inherit') {
    baseMode = task.budgetPolicy;
    source = 'task-policy';
  } else {
    baseMode = config?.budgetMode || 'all';
    source = 'global';
  }

  let effectiveMode = baseMode;
  let softCapDowngraded = false;
  const downgradeOn = Boolean(overrides.forceSoftCap || quotaState?.downgradeActive);
  const downgradeTarget = quotaState?.downgradeTarget || config?.quotaPolicy?.downgradeTarget || 'free-only';

  if (downgradeOn && !task?.isCore) {
    // Only downgrade if target is stricter than baseMode
    const rank = { 'free-only': 0, 'low-cost': 1, all: 2 };
    if ((rank[downgradeTarget] ?? 0) < (rank[baseMode] ?? 2)) {
      effectiveMode = downgradeTarget;
      softCapDowngraded = true;
      source = 'soft-cap-downgrade';
    }
  }

  return { baseMode, effectiveMode, softCapDowngraded, source };
}

export function isModelActive(config, modelId, overrides = {}) {
  const masterEnabled = overrides.enabled ?? config?.enabled;
  if (!masterEnabled) return { active: false, reason: '总开关关闭' };
  if (overrides.enabled === undefined && config?.draining) {
    return { active: false, reason: '优雅停机中（等待当前任务结束）' };
  }
  let model = config.models?.find((m) => m.id === modelId);
  if (modelId?.startsWith('free-api/')) {
    const provider = config.freeApiProviders?.find(p => p.enabled && `free-api/${p.id}/${p.modelId}` === modelId);
    if (!provider) return { active: false, reason: '直连渠道未启用或模型未注册' };
    model = { ...freeApiModel(provider), enabled: model?.enabled !== false };
  }
  if (!model) {
    if (overrides.allowUnknown === false) {
      return { active: false, reason: '未在模型表注册的路线' };
    }
    return { active: true, reason: 'custom' };
  }
  const ch = config.channels?.[model.channel];
  const disabledChannels = new Set(overrides.disabledChannels || []);
  if ((ch && !ch.enabled) || disabledChannels.has(model.channel)) {
    return { active: false, reason: `渠道 ${ch?.label || model.channel} 已关闭` };
  }
  if (!model.enabled) return { active: false, reason: '子模型已停用' };
  const budgetMode = overrides.budgetMode ?? config.budgetMode;
  if (budgetMode === 'free-only' && !model.free) {
    return { active: false, reason: '零费用模式过滤' };
  }
  if (budgetMode === 'low-cost' && !model.free && (model.multiplier == null || model.multiplier > 0.35)) {
    return { active: false, reason: '低倍率模式过滤 (>×0.35)' };
  }
  if (
    overrides.ofmGatewayOnline === false &&
    (model.channel === 'ofm-eac' || model.channel === 'ofm-minimax')
  ) {
    return { active: false, reason: '需本机 OFM 网关在线', gatewayBlocked: true };
  }
  return { active: true, model };
}

export function evaluateTaskRoute(config, task, { health = null, nowMs = Date.now(), overrides = {}, quotaState = null } = {}) {
  const chain = Array.isArray(task?.chain) ? task.chain : [];
  const resolvedBudget = resolveTaskBudgetMode(config, task, { overrides, quotaState });
  const effectiveOverrides = { ...overrides, budgetMode: resolvedBudget.effectiveMode };
  let effectiveIndex = -1;
  let effectiveRoute = null;
  let coolingCount = 0;
  let disabledCount = 0;

  const masterChannel = normalizeMasterChannel(overrides.masterChannel ?? config?.masterChannel);
  const rawNodes = chain.map((routeId, idx) => {
    const model = config.models?.find((m) => m.id === routeId) || null;
    const sameOriginMaster = isSameOriginAsMaster(masterChannel, routeId, model);
    const act = isModelActive(config, routeId, effectiveOverrides);
    if (!act.active) {
      disabledCount += 1;
      return {
        routeId,
        index: idx,
        label: model?.label || routeId,
        sameOriginMaster,
        status: act.gatewayBlocked ? 'gateway-offline' : 'disabled',
        reason: resolvedBudget.softCapDowngraded && /过滤/.test(act.reason) ? `软上限降级 · ${act.reason}` : act.reason,
        isEffectivePrimary: false,
      };
    }

    const hEntry = health?.routes?.[routeId];
    const untilMs = hEntry?.cooldownUntil ? Date.parse(hEntry.cooldownUntil) : NaN;
    if (!Number.isNaN(untilMs) && untilMs > nowMs && !overrides.ignoreCooldown) {
      coolingCount += 1;
      return {
        routeId,
        index: idx,
        label: model?.label || routeId,
        sameOriginMaster,
        status: 'cooling-down',
        reason: hEntry.lastCategory || 'cooldown',
        remainingSec: Math.ceil((untilMs - nowMs) / 1000),
        isEffectivePrimary: false,
      };
    }

    return {
      routeId,
      index: idx,
      label: model?.label || routeId,
      sameOriginMaster,
      status: 'backup-ready',
      reason: sameOriginMaster ? '[主控同源] 默认降权' : '可用备选',
      isEffectivePrimary: false,
    };
  });

  // Auto-demote same-origin subagent routes behind non-same-origin ready routes when masterChannel != antigravity
  let chosenPos = rawNodes.findIndex((n) => n.status === 'backup-ready' && !n.sameOriginMaster);
  if (chosenPos === -1) {
    chosenPos = rawNodes.findIndex((n) => n.status === 'backup-ready');
  }
  const nodes = rawNodes.map((n, pos) => {
    if (pos === chosenPos) {
      effectiveIndex = n.index;
      effectiveRoute = n.routeId;
      return {
        ...n,
        status: 'effective',
        reason: n.sameOriginMaster ? '[主控同源] 兜底生效 #1' : '实际生效 #1',
        isEffectivePrimary: true,
      };
    }
    return n;
  });

  const configuredPrimary = chain[0] || null;
  const allBlocked = effectiveRoute === null;
  const fallbackTriggered = !allBlocked && effectiveIndex > 0;
  const masterEnabled = overrides.enabled ?? config?.enabled;
  const allBlockedReason = !allBlocked
    ? null
    : chain.length === 0
      ? 'empty-chain'
      : !masterEnabled
        ? 'master-off'
        : coolingCount > 0 && disabledCount + coolingCount === chain.length
          ? 'all-cooling-or-disabled'
          : 'all-disabled';

  return {
    taskId: task?.id,
    taskName: task?.name,
    isCore: Boolean(task?.isCore),
    budgetPolicy: task?.budgetPolicy || 'inherit',
    effectiveBudgetMode: resolvedBudget.effectiveMode,
    softCapDowngraded: resolvedBudget.softCapDowngraded,
    configuredPrimary,
    effectiveRoute,
    effectiveIndex,
    fallbackTriggered,
    allBlocked,
    allBlockedReason,
    readyCount: nodes.filter((n) => n.status === 'effective' || n.status === 'backup-ready').length,
    nodes,
  };
}

export function evaluateAllTasks(config, opts = {}) {
  const tasks = (config?.tasks || []).map((t) => evaluateTaskRoute(config, t, opts));
  let primaryDirect = 0;
  let fallbackActive = 0;
  let allBlocked = 0;
  for (const t of tasks) {
    if (t.allBlocked) allBlocked += 1;
    else if (t.fallbackTriggered) fallbackActive += 1;
    else primaryDirect += 1;
  }
  return {
    tasks,
    summary: {
      total: tasks.length,
      primaryDirect,
      fallbackActive,
      allBlocked,
    },
  };
}

export function formatModelBadge(config, routeId) {
  const m = config.models.find((x) => x.id === routeId);
  if (!m) return `\`${routeId}\``;
  if (m.channel === 'free-api') return `直连 \`${routeId}\``;
  const chName =
    m.channel === 'codex'
      ? 'Codex'
      : m.channel === 'codebuddy'
        ? 'CodeBuddy'
        : m.channel === 'ofm-kilo'
          ? 'OFM/Kilo'
          : m.channel === 'ofm-eac'
            ? 'OFM/EAC'
            : 'OFM/MiniMax';
  const cost = m.channel === 'codebuddy' && m.multiplier != null ? ` ×${m.multiplier.toFixed(2)}` : '';
  return `${chName} \`${m.modelId}\`${cost}`;
}

export function renderTeamMarkdown(config) {
  const budgetLabels = {
    all: '全渠道',
    'free-only': '仅零费用免费路线',
    'low-cost': '低倍率稳定模式（免费 + ≤×0.35）',
  };
  const masterBanner = config.enabled
    ? `> **当前协作状态**：🟢 **已启用** ｜ 预算模式：**${budgetLabels[config.budgetMode] || config.budgetMode}** ｜ 最近同步：${config.updatedAt}\n> 由 Nagi Team 控制面板与 \`~/.agents/team-config.json\` 自动同步生成。`
    : `> **当前协作状态**：🔴 **已关闭（单兵模式）** ｜ 最近同步：${config.updatedAt}\n> 用户已通过控制面板关闭多 Agent 协作。请由 **Antigravity 主 Agent 独立完成任务**，不要派发外部子 Agent CLI。`;

  const policyLabels = { inherit: '跟随全局', 'free-only': '锁定零费用', 'low-cost': '锁定低倍率', all: '全渠道放行' };
  const taskRows = config.tasks
    .map((task) => {
      const ev = evaluateTaskRoute(config, task);
      const effectiveChain = ev.nodes.filter((n) => n.status === 'effective' || n.status === 'backup-ready').map((n) => n.routeId);
      const primary = effectiveChain[0] ? formatModelBadge(config, effectiveChain[0]) : '（当前无可用启用模型，退回主 Agent 单兵执行）';
      const backups = effectiveChain.length > 1
        ? effectiveChain.slice(1).map((id) => formatModelBadge(config, id)).join(' → ')
        : '无';
      const to = task.timeouts || TIMEOUT_PRESETS[task.timeoutPreset] || TIMEOUT_PRESETS.coding;
      const pTag = `${task.isCore ? '核心' : '非核心'}·${policyLabels[task.budgetPolicy || 'inherit'] || '跟随全局'}`;
      const rh = normalizeRouteHints(task.routeHints, task.id);
      const hintParts = [];
      if (rh.keywords.length) hintParts.push(rh.keywords.slice(0, 4).join('/'));
      if (rh.fileGlobs.length) hintParts.push(rh.fileGlobs.slice(0, 3).join(', '));
      if (rh.attachTypes.length) hintParts.push(`附件:${rh.attachTypes.join('/')}`);
      const hintSuffix = hintParts.length ? ` ｜ 触发: ${hintParts.join(' · ')}` : '';
      const note = `[${pTag}] ${task.description || ''}（超时 ${to.firstSeconds}s/${to.idleSeconds}s/${to.totalSeconds}s）${hintSuffix}`;
      return `| ${task.name} | ${primary} | ${backups} | ${note} |`;
    })
    .join('\n');

  const qp = { ...createDefaultQuotaPolicy(), ...(config.quotaPolicy || {}) };
  const quotaPolicyLine = qp.enabled
    ? `> **软上限自动降级**：🟢 已开启（CodeBuddy 单日 ≥ ${qp.dailyCreditsCap} 积分 / 7日 ≥ ${qp.weeklyCreditsCap} 积分 / Codex 5h ≤ ${qp.codexMinRemainingPct}% 时，非核心任务自动降级为 \`${qp.downgradeTarget}\`）`
    : '> **软上限自动降级**：⚪ 已关闭';
  const rp = { ...createDefaultRedactionPolicy(), ...(config.redactionPolicy || {}) };
  const redactionLine = rp.enabled
    ? `> **敏感信息脱敏网关**：🛡️ 已开启（范围：${rp.scope === 'free-public-only' ? '仅免费/公开网关' : '全部外部子 Agent'} · 回包自动还原：${rp.restoreOnReturn ? '开' : '关'}）`
    : '> **敏感信息脱敏网关**：⚪ 已关闭';
  const rtp = { ...createDefaultRoutingPolicy(), ...(config.routingPolicy || {}) };
  const routingLine = `> **智能路由与同会话避坑**：🧠 隐式提示 ${rtp.enableRouteHints ? '开' : '关'} ｜ 同会话失败避坑 ${rtp.enableStickyAvoidance ? `开（阈值 ${rtp.stickyThreshold} 次 · ${rtp.stickyTtlMinutes}m 窗口）` : '关'}`;

  const channelSummary = Object.values(config.channels)
    .map((ch) => {
      const chModels = config.models.filter((m) => m.channel === ch.id);
      const enabledCount = chModels.filter((m) => isModelActive(config, m.id).active).length;
      const status = !config.enabled ? '⚪ 总开关关闭' : ch.enabled ? `🟢 已开启（${enabledCount}/${chModels.length} 可用）` : '🔴 已关闭';
      return `| ${ch.label} | ${status} | ${ch.billing} | ${ch.description || ''} |`;
    })
    .join('\n');

  const ofmGroups = [
    { key: 'ofm-kilo', title: 'Kilo 免费池（支持网关离线自动直连）' },
    { key: 'ofm-eac', title: 'EAC 已授权池（需本机 OFM 网关在线）' },
    { key: 'ofm-minimax', title: 'MiniMax Code 账号池（需本机 OFM 网关在线）' },
  ];
  const ofmRows = ofmGroups
    .map((g) => {
      const activeIds = config.models
        .filter((m) => m.channel === g.key && isModelActive(config, m.id).active)
        .map((m) => `\`${m.modelId}\`（${m.latencyHint}）`);
      return `| ${g.title} | ${activeIds.length ? activeIds.join('、') : '（当前均已停用）'} |`;
    })
    .join('\n');

  return `# Nagi Team 全局模型表与协作规则（v${PLUGIN_VERSION}）

${masterBanner}
${quotaPolicyLine}
${redactionLine}
${routingLine}

由 Nagi Team 插件读取。默认由 **Antigravity** 担任主 Agent，负责拆任务、选模型派单、处理子模型超时/失败回退，并按**弱验收（大致浏览通过）**直接整合交付。项目 \`AGENTS.md\` 或用户当次指定的模型、预算和权限优先。

## 渠道启停状态

| 子 Agent 渠道 | 当前状态 | 计费 / 认证 | 说明 |
| --- | --- | --- | --- |
${channelSummary}

## 默认任务派单表（已按启用状态与优先级实时生成）

| 任务类型 | 默认执行（优先级 #1） | 自动备用 / 升级顺序（#2 → #4） | 说明与超时 |
| --- | --- | --- | --- |
${taskRows}

## 弱验收交付规则（大致浏览通过）

已去除重型 Agent 自我验收（不跑 \`prove-it\`、SHA-256 验收合同或默认强制二审）。确认子进程成功退出且产出非空后，由 Antigravity 主 Agent **大致浏览**结构、核心内容与代码轮廓，无明显乱码、截断或严重跑题即直接整合交付。

## 子模型超时、失败与熔断处理

统一通过 \`~/.gemini/config/plugins/nagi-team/scripts/\` 下的包装脚本调用（自动校验 \`~/.agents/team-config.json\` 开关状态，并共享 \`~/.agents/nagi-team-runtime/health-state.json\` 冷却状态）：

- **分层超时 + Windows 进程树清理**：首输出/首事件超时、空闲卡死超时与总上限，超时退出码 \`124\`，取消 \`130\`，开关拦截 \`4\`。
- **自动冷却与回退**：\`402\` / Codex \`usage limit\` 冷却 15 分钟；\`429\` 按 \`Retry-After\` 或 2 分钟指数退避；连续超时 ≥ 2 次冷却；本机 OFM 网关离线时已确认 Kilo \`:free\` 自动直连 \`https://ai-gateway.kilo.ai/api/v1\`。

## Windows 无头调用模板

\`\`\`powershell
$plugin = Join-Path $env:USERPROFILE '.gemini/config/plugins/nagi-team'

# Codex 子代理
node "$plugin/scripts/codex-dispatch.mjs" --task ./task.md --model gpt-6.2-sol --fallback gpt-6.1-sol --sandbox read-only --out-dir ./codex-01

# CodeBuddy 子代理（文件任务加 --workspace-files）
node "$plugin/scripts/codebuddy-text.cjs" --task ./task.md --model hy4flash-free --fallback deepseek-v4.1-flash --idle-seconds 60 --timeout-seconds 180 --out-dir ./cb-01

# DSH Our Free Model 子代理（仅允许已确认白名单，网关离线自动直连 Kilo）
node "$plugin/scripts/ofm-dispatch.mjs" --task ./task.md --model 'our-free-model/meta/muse-ember-1.1:free' --auto-kilo --out-dir ./ofm-01
\`\`\`

## DSH Our Free Model 当前已启用子模型（仅确认可用白名单）

| 渠道分组 | 当前已启用模型 ID |
| --- | --- |
${ofmRows}
`;
}

export function renderAgentsRulesMarkdown(config) {
  const budgetLabels = {
    all: '全渠道',
    'free-only': '仅免费',
    'low-cost': '低倍率',
  };
  const roiLabels = {
    balanced: '均衡门控',
    aggressive: '极度激进外包（保主控额度）',
    coarse: '反向粗粒度外包（防弱主控拆碎）',
  };
  const masterChannel = normalizeMasterChannel(config?.masterChannel);
  const masterLabel = MASTER_CHANNEL_LABELS[masterChannel] || 'Antigravity';
  const roiThreshold = normalizeRoiThreshold(config?.roiThreshold);
  const roiLabel = roiLabels[roiThreshold] || '均衡门控';
  const selfBlock = config?.selfBlock !== false;
  const budgetLabel = budgetLabels[config?.budgetMode] || config?.budgetMode || 'all';
  const enabled = config?.enabled !== false;
  const draining = Boolean(config?.draining);
  const autoDelegate = config?.autoDelegate !== false;

  let statusHeader;
  let triggerRule;
  if (!enabled) {
    statusHeader = `> **当前模式**：🔴 **总开关已关闭（单兵模式）** — 请由 ${masterLabel} 直接独立完成任务，**不要**主动调用 \`nagi_dispatch\`（除非用户本轮显式要求重新开启或指定调用）。`;
    triggerRule = '1. **单兵静默**：总开关关闭期间不主动派单，零额外开销。';
  } else if (draining) {
    statusHeader = `> **当前模式**：🟡 **优雅停机中（Drain）** — 暂停接收新子任务派单，请由 ${masterLabel} 直接处理新请求直至现有子任务收尾。`;
    triggerRule = '1. **停机保护**：Drain 期间不再发起新派单。';
  } else if (autoDelegate) {
    statusHeader = `> **当前模式**：🟢 **已开启 · 默认自动协同**（主控：${masterLabel} ｜ 策略：${roiLabel} ｜ 预算：${budgetLabel}） — **无需用户口头要求**，符合派单特征即直接调用 \`nagi_dispatch\`！`;
    if (roiThreshold === 'aggressive') {
      triggerRule = `1. **激进外包分流（保 ${masterLabel} 额度）**：
   - **默认外包**：读 2+ 文件、写 20 行以上脚本、检索、初稿与分析一律调用 \`nagi_dispatch\` 外包给异源免费池 / CodeBuddy；${masterLabel} 仅负责拆任务与拍板。
   - **同源防套娃**：与主控同源的子通道默认降权，并强制开启 \`selfBlock\`（\`NAGI_IS_SUBAGENT=1\`）。`;
    } else if (roiThreshold === 'coarse') {
      triggerRule = `1. **反向粗粒度外包（单次 1~2 步）**：
   - **整包下派**：禁止把复杂需求拆碎，直接整包交给 CodeBuddy 高档位或 Codex 余量完成；${masterLabel} 仅负责传话与简单汇总。`;
    } else {
      triggerRule = `1. **默认自动分流（无需用户主动提醒）**：
   - **A 档（默认主动调 \`nagi_dispatch\`）**：独立编写/重构较长代码、脚本、测试或页面（预计 >80 行或多文件）；长文档/报告/演讲稿/翻译/多材料对比；可并行的 2+ 独立子任务；疑难排错、深度代码检阅、架构评审或看图分析。
   - **B 档（${masterLabel} 直接秒做）**：简短对话问答/概念解释；1~10 行小改或配置微调；强依赖本机交互环境/浏览器/IDE 操作。`;
    }
  } else {
    statusHeader = `> **当前模式**：🟡 **已开启 · 按需派单**（主控：${masterLabel} ｜ 预算：${budgetLabel}） — 仅在用户明确要求下派、指定模型或遇到疑难/专长任务时调用 \`nagi_dispatch\`。`;
    triggerRule = `1. **按需触发**：用户显式要求下派/指定模型、疑难问题/第二意见、看图/长文档/多文件并行时调用 \`nagi_dispatch\`；其余常规任务由 ${masterLabel} 自行完成。`;
  }

  return `# Nagi Team 多 Agent 协作规则（${masterLabel} 主控 · v${PLUGIN_VERSION}）

${statusHeader}

${triggerRule}
2. **原生 MCP 零开销派单（免反复确认）**：
   - 单任务调用 \`nagi_dispatch\`，多阶段拓扑依赖（如先并发调研再汇总重构）单次调用 \`nagi_dispatch_batch\`（\`dependsOn\` 自动注入上游工单与摘要）；查进度用 \`nagi_run_status\`、读提纯正文用 \`nagi_read_result\`，**无需每次先 \`read_file\` 读取 \`team-config.json\` 或 \`team.md\`**。
   - 任务卡保持紧凑，大文件用 \`@file:路径#L起-L止\` 或 \`refs\` 传递，由本地脚本自动切片内联；若 \`nagi_dispatch\` 返回 \`SELF_HANDLE\` 则直接自做。
3. **全渠道流式心跳与跨渠道接力**：
   - CodeBuddy / Codex / DSH OFM / 免费直连 API 全部启用流式心跳或超时控制；真失败后自动跨渠道接力，可写任务已有落盘文件时阻止盲目覆盖。
4. **防递归与运行态安全保护**：
   - 防同源递归隔离（\`selfBlock=${selfBlock ? 'on' : 'off'}\`）：子进程自动携带 \`NAGI_IS_SUBAGENT=1\` 并屏蔽嵌套派单工具。
   - 有子任务在跑（\`activeRuns > 0\`）时，**禁止硬关停总开关或热更新/覆盖 Nagi 插件本身**；需关停时走优雅停机（Drain）。
5. **固定工单 + 弱验收交付**：
   - 统一接收/输出精简 **Nagi Ticket v1**（状态/路线/用量与省下 ${masterLabel} 等效用量/产出/摘要/风险），主 Agent 大致浏览通过即交付，不跑重型自我验收。
6. **可视化控制**：面板工具 \`open_nagi_team_panel\`（无 Webview 宿主自动降级本机 HTTP 独立小窗），桌面置顶悬浮窗 \`nagi_toggle_hud\`。
`;
}

export function renderCursorRulesMdc(config) {
  const body = renderAgentsRulesMarkdown(config);
  return `---
description: Nagi Team Multi-Agent Orchestration Rules
alwaysApply: true
---

${body}`;
}

const MANAGED_BEGIN = '<!-- nagi-team:begin -->';
const MANAGED_END = '<!-- nagi-team:end -->';

export function mergeManagedRuleBlock(existingText, managedBody) {
  const block = `${MANAGED_BEGIN}\n${String(managedBody || '').trim()}\n${MANAGED_END}`;
  const raw = String(existingText || '');
  if (!raw.trim()) return `${block}\n`;
  const startIdx = raw.indexOf(MANAGED_BEGIN);
  const endIdx = raw.indexOf(MANAGED_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = raw.slice(0, startIdx).replace(/\s+$/, '');
    const after = raw.slice(endIdx + MANAGED_END.length).replace(/^\s+/, '');
    return [before, block, after].filter(Boolean).join('\n\n') + '\n';
  }
  return `${raw.replace(/\s+$/, '')}\n\n${block}\n`;
}

export function syncMultiTargetRules(
  config,
  {
    agentsMdPath = null,
    claudeMdPath = process.env.NAGI_CLAUDE_MD_PATH || path.join(os.homedir(), '.claude', 'CLAUDE.md'),
    cursorMdcPath = process.env.NAGI_CURSOR_MDC_PATH || null,
    isDefaultConfig = false,
    extraRuleTargets = null,
  } = {},
) {
  const synced = [];
  const rulesMd = renderAgentsRulesMarkdown(config);
  if (agentsMdPath && fs.existsSync(path.dirname(agentsMdPath))) {
    const isPluginOwned = path.resolve(agentsMdPath) === path.resolve(DEFAULT_AGENTS_MD_PATH);
    if (isPluginOwned || !fs.existsSync(agentsMdPath)) {
      atomicWrite(agentsMdPath, rulesMd);
    } else {
      const existing = fs.readFileSync(agentsMdPath, 'utf8');
      // Preserve user custom instructions outside the managed block
      const nextContent = existing.includes('# Nagi Team 多 Agent 协作规则') && !existing.includes(MANAGED_BEGIN)
        ? rulesMd
        : mergeManagedRuleBlock(existing, rulesMd);
      atomicWrite(agentsMdPath, nextContent);
    }
    synced.push(agentsMdPath);
  }
  const explicitTargets = Array.isArray(extraRuleTargets) ? extraRuleTargets : [];
  const claudeTarget = explicitTargets.find((t) => t?.kind === 'claude')?.path || (isDefaultConfig ? claudeMdPath : null);
  if (claudeTarget && fs.existsSync(path.dirname(claudeTarget))) {
    const existing = fs.existsSync(claudeTarget) ? fs.readFileSync(claudeTarget, 'utf8') : '';
    atomicWrite(claudeTarget, mergeManagedRuleBlock(existing, rulesMd));
    synced.push(claudeTarget);
  }
  const cursorTarget = explicitTargets.find((t) => t?.kind === 'cursor')?.path || (isDefaultConfig ? cursorMdcPath : null);
  if (cursorTarget && fs.existsSync(path.dirname(cursorTarget))) {
    atomicWrite(cursorTarget, renderCursorRulesMdc(config));
    synced.push(cursorTarget);
  }
  return synced;
}

function writeConfigUnlocked(
  config,
  {
    configPath = DEFAULT_CONFIG_PATH,
    teamMdPath = DEFAULT_TEAM_MD_PATH,
    agentsMdPath = null,
    syncMarkdown = true,
    syncAgentsRules = true,
    expectedRevision = null,
    allowCorruptOverwrite = false,
  } = {},
) {
  if (config?._configCorrupt && !allowCorruptOverwrite) {
    const err = new Error('配置文件处于损坏保护态，已拒绝自动覆写原文件');
    err.code = 'NAGI_CONFIG_CORRUPT_PROTECTED';
    throw err;
  }
  let prevRevision = 0;
  let existingCorrupt = false;
  if (fs.existsSync(configPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
      if (!prev || typeof prev !== 'object' || !Array.isArray(prev.models) || !Array.isArray(prev.tasks)) {
        existingCorrupt = true;
      } else {
        prevRevision = Number(prev.revision || 0);
      }
    } catch {
      existingCorrupt = true;
    }
  }
  if (existingCorrupt && !allowCorruptOverwrite) {
    const err = new Error('磁盘配置文件已损坏或结构无效，已拒绝覆盖原文件（请先修复或显式恢复默认）');
    err.code = 'NAGI_CONFIG_CORRUPT_PROTECTED';
    throw err;
  }
  if (expectedRevision != null && Number.isFinite(Number(expectedRevision)) && prevRevision !== Number(expectedRevision)) {
    const conflict = new Error(`配置版本冲突（磁盘 revision=${prevRevision} !== 提交 expectedRevision=${expectedRevision}），已拒绝非一致整包覆盖`);
    conflict.code = 'NAGI_CONFIG_CONFLICT';
    conflict.diskRevision = prevRevision;
    throw conflict;
  }
  const sanitized = JSON.parse(JSON.stringify(config, omitApiKey));
  const next = {
    ...normalizeFreeApiConfig(sanitized),
    version: 1,
    revision: Math.max(prevRevision, Number(config?.revision || 0)) + 1,
    autoDelegate: config?.autoDelegate !== false,
    masterChannel: normalizeMasterChannel(config?.masterChannel),
    roiThreshold: normalizeRoiThreshold(config?.roiThreshold),
    selfBlock: config?.selfBlock !== false,
    quotaPolicy: normalizeQuotaPolicy(config?.quotaPolicy),
    codexPolicy: { ...createDefaultCodexPolicy(), ...sanitized.codexPolicy },
    updatedAt: new Date().toISOString(),
  };
  delete next._configCorrupt;
  delete next._configError;
  atomicWrite(configPath, `${JSON.stringify(next, null, 2)}\n`);
  if (syncMarkdown) {
    atomicWrite(teamMdPath, renderTeamMarkdown(next));
  }
  const hostCanonicalConfigPath = path.resolve(path.join(os.homedir(), '.agents', 'team-config.json'));
  const isDefaultConfig = !process.env.NAGI_TEAM_CONFIG_PATH && path.resolve(configPath) === hostCanonicalConfigPath;
  const resolvedAgentsPath = agentsMdPath || (isDefaultConfig ? DEFAULT_AGENTS_MD_PATH : null);
  if (syncAgentsRules) {
    syncMultiTargetRules(next, {
      agentsMdPath: resolvedAgentsPath,
      isDefaultConfig,
      extraRuleTargets: arguments[1]?.extraRuleTargets,
    });
  }
  return next;
}

export function saveConfig(config, opts = {}) {
  const configPath = opts.configPath || DEFAULT_CONFIG_PATH;
  return withJsonFileLock(
    configPath,
    () => writeConfigUnlocked(config, opts),
    { timeoutMs: 2500 },
  );
}

/**
 * Atomic read-modify-write under file lock. Reads the latest disk config inside the lock,
 * blocks on corrupt configs, applies only the targeted mutation, and increments revision.
 */
export function mutateConfigLocked(mutator, opts = {}) {
  const configPath = opts.configPath || DEFAULT_CONFIG_PATH;
  return withJsonFileLock(
    configPath,
    () => {
      // A first patch already holds this lock. loadConfig would try to acquire it again to save defaults.
      const current = fs.existsSync(configPath) ? loadConfig(configPath) : createDefaultConfig();
      if (current?._configCorrupt && !opts.allowCorruptOverwrite) {
        const err = new Error('配置文件处于损坏保护态，已拒绝自动修改');
        err.code = 'NAGI_CONFIG_CORRUPT_PROTECTED';
        throw err;
      }
      const mutated = mutator(current);
      if (mutated === false || mutated === null) {
        return current;
      }
      const nextCfg = mutated && typeof mutated === 'object' ? mutated : current;
      return writeConfigUnlocked(nextCfg, opts);
    },
    { timeoutMs: 2500 },
  );
}

export function loadUsageLedger(ledgerPath = DEFAULT_USAGE_LEDGER_PATH, { strict = false } = {}) {
  try {
    if (fs.existsSync(ledgerPath)) {
      const parsed = JSON.parse(fs.readFileSync(ledgerPath, 'utf8').replace(/^\uFEFF/, ''));
      if (parsed && typeof parsed === 'object' && parsed.channels) return parsed;
      if (strict) throw new Error('用量账本格式异常，已取消校准');
    }
  } catch (err) {
    if (strict) throw err;
    // Start fresh.
  }
  return { version: 1, updatedAt: new Date().toISOString(), channels: {}, models: {}, recent: [] };
}

export function setCodeBuddyCalibration(
  { slotId = 'default', officialRemaining, source = 'manual', note = '' },
  ledgerPath = DEFAULT_USAGE_LEDGER_PATH,
) {
  if (!Number.isFinite(officialRemaining) || officialRemaining < 0) {
    throw new Error('officialRemaining 必须是非负有限数字');
  }
  const cleanSlot = typeof slotId === 'string' ? slotId.trim() : '';
  if (
    !cleanSlot ||
    (cleanSlot !== 'default' && !/^[A-Za-z0-9_-]{1,24}$/.test(cleanSlot)) ||
    ['__proto__', 'prototype', 'constructor'].includes(cleanSlot)
  ) {
    throw new Error('无效的 CodeBuddy 槽位 slotId');
  }
  if (typeof source !== 'string' || typeof note !== 'string') throw new Error('source 和 note 必须是字符串');
  return withJsonFileLock(ledgerPath, () => {
    const ledger = loadUsageLedger(ledgerPath, { strict: true });
    const calibratedAt = new Date().toISOString();
    const anchor = { officialRemaining, calibratedAt, spentSinceCalibration: 0, source, note };
    ledger.cbCalibration ??= {};
    if (Array.isArray(ledger.cbCalibration) || typeof ledger.cbCalibration !== 'object') {
      throw new Error('校准记录格式异常，已取消校准');
    }
    ledger.cbCalibration[cleanSlot] = anchor;
    ledger.updatedAt = calibratedAt;
    atomicWrite(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
    return anchor;
  });
}

export function computeCalibratedCodeBuddyBalance(ledger, { slotId = 'default' } = {}) {
  const anchor = ledger?.cbCalibration?.[slotId];
  const since = Date.parse(anchor?.calibratedAt);
  if (!Number.isFinite(since) || !Number.isFinite(anchor?.officialRemaining) || anchor.officialRemaining < 0) {
    return { calibrated: false };
  }
  const { officialRemaining, calibratedAt, source } = anchor;
  let recentDelta = 0;
  for (const row of Array.isArray(ledger.recent) ? ledger.recent : []) {
    if (row?.channel !== 'codebuddy' || (row.accountSlot ?? row.slotId ?? 'default') !== slotId || !(Date.parse(row.at) > since)) continue;
    const cost = Number(row.estimatedCredits);
    if (Number.isFinite(cost) && cost > 0) recentDelta += cost;
  }
  const persistedSpent = Number.isFinite(anchor.spentSinceCalibration) && anchor.spentSinceCalibration > 0
    ? anchor.spentSinceCalibration
    : 0;
  const delta = Math.max(persistedSpent, recentDelta);
  return {
    calibrated: true,
    officialRemaining,
    deltaSinceCalibration: Number(delta.toFixed(4)),
    estimatedRemaining: delta === 0 ? officialRemaining : Math.max(0, Number((officialRemaining - delta).toFixed(4))),
    calibratedAt,
    source,
  };
}

export function recordUsageEvent(
  {
    channel,
    slotId,
    accountSlot,
    route,
    model,
    ok,
    durationMs = 0,
    firstOutputMs = null,
    inputTokens = 0,
    cachedInputTokens = 0,
    outputTokens = 0,
    estimatedCredits = 0,
    savedAgTokens = 0,
    savedAgTurns = 0,
    savedAgCreditsEquiv = 0,
    wastedTokens = 0,
    wastedCredits = 0,
    wastedQuotaPct = 0,
    agOrchestrationLossTokens = 0,
    billingType = null,
    subagentCostLabel = null,
    errorCategory = null,
    attemptUid = null,
    timestamp = null,
  },
  ledgerPath = DEFAULT_USAGE_LEDGER_PATH,
) {
  try {
    withJsonFileLock(ledgerPath, () => {
      const ledger = loadUsageLedger(ledgerPath);
      if (attemptUid && Array.isArray(ledger.recent) && ledger.recent.some((r) => r.attemptUid === attemptUid)) {
        return;
      }
      const nowIso = timestamp || new Date().toISOString();
      const today = nowIso.slice(0, 10);
      const totalTok = (Number(inputTokens) || 0) + (Number(outputTokens) || 0);
      const effCachedTok = Math.min(Number(inputTokens) || 0, Math.max(0, Number(cachedInputTokens) || 0));
      const effWastedTok = !ok ? (Number(wastedTokens) || totalTok) : 0;
      const effWastedCredits = !ok ? Number((Number(wastedCredits) || Number(estimatedCredits) || 0).toFixed(4)) : 0;
      const effWastedQuotaPct = !ok ? Number(Math.max(0, Number(wastedQuotaPct) || 0).toFixed(2)) : 0;
      const effAgLoss = !ok ? Math.max(0, Number(agOrchestrationLossTokens) || 350) : 0;
      const costChannel =
        channel === 'codex' || String(route || '').startsWith('codex/')
          ? 'codex'
          : channel === 'free-api' || route?.startsWith('free-api/')
            ? (isFreeApiRoute(route) ? 'free' : 'account')
          : channel === 'ofm-minimax' || String(route || '').startsWith('minimax/')
            ? 'account'
            : billingType === 'free' ||
                channel === 'ofm-kilo' ||
                channel === 'ofm-eac' ||
                route === 'codebuddy/hy4flash-free'
              ? 'free'
              : 'codebuddy';

      const bump = (bucket) => {
        bucket.calls = (bucket.calls || 0) + 1;
        if (!ok) {
          bucket.failed = (bucket.failed || 0) + 1;
          bucket.wastedTokens = (bucket.wastedTokens || 0) + effWastedTok;
          bucket.wastedCredits = Number(((bucket.wastedCredits || 0) + effWastedCredits).toFixed(4));
          bucket.wastedQuotaPct = Number(((bucket.wastedQuotaPct || 0) + effWastedQuotaPct).toFixed(2));
        }
        bucket.inputTokens = (bucket.inputTokens || 0) + (Number(inputTokens) || 0);
        bucket.cachedInputTokens = (bucket.cachedInputTokens || 0) + effCachedTok;
        bucket.outputTokens = (bucket.outputTokens || 0) + (Number(outputTokens) || 0);
        bucket.estimatedCredits = Number(((bucket.estimatedCredits || 0) + (Number(estimatedCredits) || 0)).toFixed(4));
        bucket.lastAt = nowIso;
        bucket.today = bucket.todayDate === today ? (bucket.today || 0) + 1 : 1;
        bucket.todayDate = today;
      };
      ledger.channels[channel] ??= {};
      bump(ledger.channels[channel]);
      ledger.models[route] ??= { channel, model };
      bump(ledger.models[route]);
      if (ok && Number(durationMs) > 0) {
        const prevSamples = Array.isArray(ledger.models[route].recentSamples) ? ledger.models[route].recentSamples : [];
        ledger.models[route].recentSamples = [
          {
            at: nowIso,
            durationMs: Math.round(Number(durationMs)),
            firstOutputMs: firstOutputMs != null ? Math.round(Number(firstOutputMs)) : null,
          },
          ...prevSamples,
        ].slice(0, 7);
      }
      ledger.dailyCredits ??= {};
      ledger.dailyCredits[today] = Number(((ledger.dailyCredits[today] || 0) + (Number(estimatedCredits) || 0)).toFixed(4));
      // P1-01: Persist cumulative CodeBuddy spend per calibrated slot so recent[120] eviction never inflates remaining balance.
      if (channel === 'codebuddy' && Number.isFinite(Number(estimatedCredits)) && Number(estimatedCredits) > 0) {
        const effSlot = accountSlot ?? slotId ?? 'default';
        const anchor = ledger.cbCalibration?.[effSlot];
        const anchorMs = Date.parse(anchor?.calibratedAt);
        const eventMs = Date.parse(nowIso);
        if (anchor && Number.isFinite(anchorMs) && Number.isFinite(eventMs) && eventMs > anchorMs) {
          anchor.spentSinceCalibration = Number(((Number(anchor.spentSinceCalibration) || 0) + Number(estimatedCredits)).toFixed(4));
        }
      }
      ledger.dailySavedAgTokens ??= {};
      ledger.dailySavedAgTokens[today] = (ledger.dailySavedAgTokens[today] || 0) + (Number(savedAgTokens) || 0);
      ledger.dailySavedAgTurns ??= {};
      ledger.dailySavedAgTurns[today] = (ledger.dailySavedAgTurns[today] || 0) + (Number(savedAgTurns) || 0);
      ledger.dailyWastedTokens ??= {};
      ledger.dailyWastedTokens[today] = (ledger.dailyWastedTokens[today] || 0) + effWastedTok;
      ledger.dailyWastedCredits ??= {};
      ledger.dailyWastedCredits[today] = Number(((ledger.dailyWastedCredits[today] || 0) + effWastedCredits).toFixed(4));
      ledger.dailyWastedQuotaPct ??= {};
      ledger.dailyWastedQuotaPct[today] = Number(((ledger.dailyWastedQuotaPct[today] || 0) + effWastedQuotaPct).toFixed(2));
      ledger.dailyAgLossTokens ??= {};
      ledger.dailyAgLossTokens[today] = (ledger.dailyAgLossTokens[today] || 0) + effAgLoss;
      ledger.dailyWastedCalls ??= {};
      if (!ok) {
        ledger.dailyWastedCalls[today] = (ledger.dailyWastedCalls[today] || 0) + 1;
        ledger.dailyWastedByChannel ??= {};
        ledger.dailyWastedByChannel[today] ??= {
          codex: { calls: 0, tokens: 0, quotaDeltaPct: 0 },
          codebuddy: { calls: 0, tokens: 0, credits: 0 },
          free: { calls: 0, tokens: 0 },
          account: { calls: 0, tokens: 0 },
        };
        const chBucket = ledger.dailyWastedByChannel[today][costChannel];
        if (chBucket) {
          chBucket.calls = (chBucket.calls || 0) + 1;
          chBucket.tokens = (chBucket.tokens || 0) + effWastedTok;
          if (costChannel === 'codex') {
            chBucket.quotaDeltaPct = Number(((chBucket.quotaDeltaPct || 0) + effWastedQuotaPct).toFixed(2));
          } else if (costChannel === 'codebuddy') {
            chBucket.credits = Number(((chBucket.credits || 0) + effWastedCredits).toFixed(4));
          }
        }
      }

      const dayKeys = Object.keys(ledger.dailyCredits).sort();
      if (dayKeys.length > 30) {
        for (const oldKey of dayKeys.slice(0, dayKeys.length - 30)) {
          delete ledger.dailyCredits[oldKey];
          delete ledger.dailySavedAgTokens[oldKey];
          delete ledger.dailySavedAgTurns[oldKey];
          delete ledger.dailyWastedTokens[oldKey];
          delete ledger.dailyWastedCredits[oldKey];
          delete ledger.dailyWastedQuotaPct[oldKey];
          delete ledger.dailyAgLossTokens[oldKey];
          delete ledger.dailyWastedCalls[oldKey];
          if (ledger.dailyWastedByChannel) delete ledger.dailyWastedByChannel[oldKey];
        }
      }
      ledger.recent = [
        {
          at: nowIso,
          attemptUid: attemptUid || undefined,
          channel,
          slotId,
          accountSlot,
          route,
          model,
          ok,
          durationMs,
          firstOutputMs: firstOutputMs != null ? Math.round(Number(firstOutputMs)) : null,
          inputTokens,
          cachedInputTokens: effCachedTok,
          outputTokens,
          estimatedCredits,
          savedAgTokens: Number(savedAgTokens) || 0,
          savedAgTurns: Number(savedAgTurns) || 0,
          savedAgCreditsEquiv: Number(savedAgCreditsEquiv) || 0,
          wastedTokens: effWastedTok,
          wastedCredits: effWastedCredits,
          wastedQuotaPct: effWastedQuotaPct,
          agOrchestrationLossTokens: effAgLoss,
          billingType: billingType || null,
          subagentCostLabel: subagentCostLabel || null,
          errorCategory,
        },
        ...(ledger.recent || []),
      ].slice(0, 120);
      ledger.updatedAt = new Date().toISOString();
      atomicWrite(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
    });
  } catch {
    // Non-fatal telemetry.
  }
}

export function computeEfficiencyStats(config, ledger, traces = [], nowMs = Date.now()) {
  const dayMs = 24 * 3600 * 1000;
  const todayKey = new Date(nowMs).toISOString().slice(0, 10);
  const days = Array.from({ length: 7 }, (_, index) => new Date(nowMs - index * dayMs).toISOString().slice(0, 10));
  const weekCutoffMs = Date.parse(days.at(-1));
  const freeRouteSet = new Set((config?.models || []).filter((m) => m.free).map((m) => m.id));
  const labelMap = new Map((config?.models || []).map((m) => [m.id, m.label]));

  // 1. Per-model rolling 7-call latency stats (merge ledger recentSamples + trace attempts)
  const samplesByRoute = new Map();
  const pushSample = (route, sample) => {
    if (!route || !sample || !(Number(sample.durationMs) > 0)) return;
    if (!samplesByRoute.has(route)) samplesByRoute.set(route, []);
    samplesByRoute.get(route).push({
      at: sample.at || '',
      durationMs: Math.round(Number(sample.durationMs)),
      firstOutputMs: sample.firstOutputMs != null ? Math.round(Number(sample.firstOutputMs)) : null,
    });
  };

  for (const [route, info] of Object.entries(ledger?.models || {})) {
    for (const s of info?.recentSamples || []) pushSample(route, s);
  }
  for (const r of ledger?.recent || []) {
    if (r.ok && r.durationMs > 0) pushSample(r.route, r);
  }
  for (const t of traces || []) {
    for (const a of t.attempts || []) {
      if (a.ok && a.durationMs > 0) {
        pushSample(a.route, { at: t.finishedAt || t.startedAt, durationMs: a.durationMs, firstOutputMs: a.firstOutputMs });
      }
    }
  }

  const modelLatencies = {};
  let fastestModel = null;
  for (const [route, list] of samplesByRoute.entries()) {
    // Deduplicate closely-timed identical samples and keep latest 7
    const seen = new Set();
    const unique = [];
    for (const s of list.sort((a, b) => Date.parse(b.at || 0) - Date.parse(a.at || 0))) {
      const sig = `${(s.at || '').slice(0, 19)}:${s.durationMs}`;
      if (seen.has(sig)) continue;
      seen.add(sig);
      unique.push(s);
      if (unique.length >= 7) break;
    }
    if (unique.length === 0) continue;
    const avgDurationMs = Math.round(unique.reduce((acc, x) => acc + x.durationMs, 0) / unique.length);
    const ttfts = unique.map((x) => x.firstOutputMs).filter((v) => v != null && v > 0);
    const avgTtftMs = ttfts.length > 0 ? Math.round(ttfts.reduce((acc, v) => acc + v, 0) / ttfts.length) : null;
    modelLatencies[route] = { sampleCount: unique.length, avgDurationMs, avgTtftMs };
    if (!fastestModel || avgDurationMs < fastestModel.avgDurationMs) {
      fastestModel = { route, label: labelMap.get(route) || route, avgDurationMs, avgTtftMs };
    }
  }

  // 2. Weekly savings & efficiency summary from ledger.recent (last 7 days)
  let weeklyTotalCalls = 0;
  let weeklySuccessCalls = 0;
  let weeklyFreeCalls = 0;
  let weeklyPaidCalls = 0;
  let weeklyCodexCalls = 0;
  let estimatedCreditsSaved = 0;
  let durSum = 0;
  let durCount = 0;
  let ttftSum = 0;
  let ttftCount = 0;

  for (const r of ledger?.recent || []) {
    const ts = Date.parse(r.at || '');
    if (Number.isNaN(ts) || ts < weekCutoffMs) continue;
    weeklyTotalCalls += 1;
    if (r.ok) {
      weeklySuccessCalls += 1;
      if (r.durationMs > 0) { durSum += r.durationMs; durCount += 1; }
      if (r.firstOutputMs != null && r.firstOutputMs > 0) { ttftSum += r.firstOutputMs; ttftCount += 1; }
    }
    const isFree = r.route?.startsWith('free-api/') ? isFreeApiRoute(r.route)
      : freeRouteSet.has(r.route) || r.route === 'codebuddy/hy4flash-free' || r.route?.startsWith('our-free-model/');
    if (r.channel === 'codex') {
      weeklyCodexCalls += 1;
    } else if (isFree) {
      weeklyFreeCalls += 1;
      // Estimate credits saved vs mid-tier paid baseline (~0.15 credits per call, scaled by token volume if available)
      const tok = (r.inputTokens || 0) + (r.outputTokens || 0);
      estimatedCreditsSaved += tok > 0 ? Math.max(0.05, (tok / 10000) * 0.15) : 0.15;
    } else {
      weeklyPaidCalls += 1;
    }
  }

  // Include recent traces if ledger.recent had fewer entries (e.g., older calls before ledger field existed)
  if (weeklyTotalCalls === 0 && Array.isArray(traces) && traces.length > 0) {
    for (const t of traces) {
      if (t?.isAggregate === true || t?.channel === 'dag') continue;
      const ts = Date.parse(t.startedAt || '');
      if (Number.isNaN(ts) || ts < weekCutoffMs) continue;
      weeklyTotalCalls += 1;
      if (t.ok) {
        weeklySuccessCalls += 1;
        if (t.durationMs > 0) { durSum += t.durationMs; durCount += 1; }
        if (t.firstOutputMs != null && t.firstOutputMs > 0) { ttftSum += t.firstOutputMs; ttftCount += 1; }
      }
      if (t.hitRoute?.startsWith('free-api/') ? isFreeApiRoute(t.hitRoute) : freeRouteSet.has(t.hitRoute) || t.hitRoute === 'codebuddy/hy4flash-free') {
        weeklyFreeCalls += 1;
        estimatedCreditsSaved += 0.15;
      }
    }
  }

  const freeSharePct = weeklyTotalCalls > 0 ? Math.round((weeklyFreeCalls / weeklyTotalCalls) * 100) : 0;
  const nonnegative = (value) => Math.max(0, Number(value) || 0);
  const usageTokens = (row) =>
    nonnegative(row.inputTokens ?? row.usage?.input_tokens ?? row.realUsage?.inputTokens) +
    nonnegative(row.outputTokens ?? row.usage?.output_tokens ?? row.realUsage?.outputTokens);
  const effectiveUsageTokens = (row) => {
    const inp = nonnegative(row.inputTokens ?? row.usage?.input_tokens ?? row.realUsage?.inputTokens);
    const rawCached = nonnegative(row.cachedInputTokens ?? row.usage?.cached_input_tokens ?? row.realUsage?.cachedInputTokens);
    const cached = inp > 0 ? Math.min(inp, rawCached) : rawCached;
    const out = nonnegative(row.outputTokens ?? row.usage?.output_tokens ?? row.realUsage?.outputTokens);
    return Math.max(0, inp - cached) + Math.round(cached * 0.1) + out;
  };
  const classifyCostChannel = (row) => {
    const ch = String(row.channel || '');
    const rt = String(row.route || '');
    if (ch === 'codex' || rt.startsWith('codex/')) return 'codex';
    if (ch === 'free-api' || rt.startsWith('free-api/')) return isFreeApiRoute(rt) ? 'free' : 'account';
    if (ch === 'ofm-minimax' || rt.startsWith('minimax/')) return 'account';
    if (
      row.billingType === 'free' ||
      freeRouteSet.has(rt) ||
      ch === 'ofm-kilo' ||
      ch === 'ofm-eac' ||
      rt === 'codebuddy/hy4flash-free' ||
      rt.startsWith('our-free-model/')
    ) {
      return 'free';
    }
    return 'codebuddy';
  };
  const makeWasteChannels = () => ({
    codex: { calls: 0, tokens: 0, quotaDeltaPct: 0 },
    codebuddy: { calls: 0, tokens: 0, credits: 0 },
    free: { calls: 0, tokens: 0 },
    account: { calls: 0, tokens: 0 },
  });
  const mergeWasteChannels = (target, src) => {
    if (!src || typeof src !== 'object') return;
    target.codex.calls = Math.max(target.codex.calls, nonnegative(src.codex?.calls));
    target.codex.tokens = Math.max(target.codex.tokens, nonnegative(src.codex?.tokens));
    target.codex.quotaDeltaPct = Math.max(target.codex.quotaDeltaPct, nonnegative(src.codex?.quotaDeltaPct));
    target.codebuddy.calls = Math.max(target.codebuddy.calls, nonnegative(src.codebuddy?.calls));
    target.codebuddy.tokens = Math.max(target.codebuddy.tokens, nonnegative(src.codebuddy?.tokens));
    target.codebuddy.credits = Math.max(target.codebuddy.credits, nonnegative(src.codebuddy?.credits));
    target.free.calls = Math.max(target.free.calls, nonnegative(src.free?.calls));
    target.free.tokens = Math.max(target.free.tokens, nonnegative(src.free?.tokens));
    target.account.calls = Math.max(target.account.calls, nonnegative(src.account?.calls));
    target.account.tokens = Math.max(target.account.tokens, nonnegative(src.account?.tokens));
  };
  const sumWasteChannels = (acc, src) => {
    acc.codex.calls += src.codex.calls;
    acc.codex.tokens += src.codex.tokens;
    acc.codex.quotaDeltaPct = Number((acc.codex.quotaDeltaPct + src.codex.quotaDeltaPct).toFixed(2));
    acc.codebuddy.calls += src.codebuddy.calls;
    acc.codebuddy.tokens += src.codebuddy.tokens;
    acc.codebuddy.credits = Number((acc.codebuddy.credits + src.codebuddy.credits).toFixed(4));
    acc.free.calls += src.free.calls;
    acc.free.tokens += src.free.tokens;
    acc.account.calls += src.account.calls;
    acc.account.tokens += src.account.tokens;
  };

  const dailyUsage = new Map(days.map((day) => [day, {
    successCalls: 0, savedAgTokens: 0, savedAgTurns: 0,
    wastedTokens: 0, wastedCredits: 0, wastedQuotaPct: 0, wastedCalls: 0, agLossTokens: 0,
    wastedByChannel: makeWasteChannels(),
  }]));
  const addUsage = (row) => {
    const bucket = dailyUsage.get(String(row.at || '').slice(0, 10));
    if (!bucket) return;
    if (row.ok) {
      bucket.successCalls += 1;
      const recordedSaved = nonnegative(
        row.savings?.netSavedAgTokens ?? row.savedAgTokens ?? row.savings?.savedAgTokens,
      );
      const fallbackNet = Math.max(0, Math.round(effectiveUsageTokens(row) * 1.15) - 350);
      bucket.savedAgTokens += recordedSaved || fallbackNet;
      bucket.savedAgTurns += nonnegative(row.savedAgTurns ?? row.savings?.savedAgTurns) || 1;
    } else {
      const wt = nonnegative(row.wastedTokens ?? row.savings?.wastedTokens
        ?? (usageTokens(row) || row.savings?.subagentTokens));
      const wc = nonnegative(row.wastedCredits ?? row.savings?.wastedCredits ?? row.estimatedCredits);
      const wq = nonnegative(
        row.wastedQuotaPct ??
          row.savings?.wastedQuotaPct ??
          row.realUsage?.primaryQuotaDeltaPct ??
          row.primaryQuotaDeltaPct,
      );
      const wcalls = nonnegative(row.wastedCalls ?? row.savings?.wastedCalls ?? 1);
      const agLoss = nonnegative(row.agOrchestrationLossTokens ?? row.savings?.agOrchestrationLossTokens) || (wcalls * 350);
      bucket.wastedTokens += wt;
      bucket.wastedCredits += wc;
      bucket.wastedQuotaPct = Number((bucket.wastedQuotaPct + wq).toFixed(2));
      bucket.wastedCalls += wcalls;
      bucket.agLossTokens += agLoss;
      const ch = classifyCostChannel(row);
      const chBucket = bucket.wastedByChannel[ch];
      if (chBucket) {
        chBucket.calls += wcalls;
        chBucket.tokens += wt;
        if (ch === 'codex') chBucket.quotaDeltaPct = Number((chBucket.quotaDeltaPct + wq).toFixed(2));
        else if (ch === 'codebuddy') chBucket.credits = Number((chBucket.credits + wc).toFixed(4));
      }
    }
  };
  const recent = ledger?.recent || [];
  for (const row of recent) addUsage(row);
  const traceOnly = [];
  for (const trace of traces || []) {
    // P1-08: Skip DAG batch aggregate traces (individual node traces/ledger rows are already counted).
    if (trace?.isAggregate === true || trace?.channel === 'dag') continue;
    const attempts = trace.attempts?.length ? trace.attempts : [trace];
    for (const attempt of attempts) {
      const row = {
        ...attempt,
        at: attempt.at || attempt.finishedAt || trace.finishedAt || trace.startedAt,
        route: attempt.route || trace.hitRoute,
        ok: attempt.ok ?? attempt.state === 'completed',
        savings: attempt.savings || (attempts.length === 1 || attempt.ok ? trace.savings : null),
      };
      const matches = (entry) => {
        if (row.attemptUid && entry.attemptUid) return row.attemptUid === entry.attemptUid;
        if (!row.route || row.route !== entry.route || row.ok !== entry.ok || !(row.durationMs > 0)) return false;
        const timeDelta = Math.abs(Date.parse(row.at) - Date.parse(entry.at));
        return timeDelta <= (trace.durationMs || 0) + 10_000 &&
          Math.abs(row.durationMs - entry.durationMs) <= 100;
      };
      if (recent.some(matches) || traceOnly.some(matches)) continue;
      traceOnly.push(row);
      addUsage(row);
    }
  }
  const fields = {
    savedAgTokens: 'dailySavedAgTokens', savedAgTurns: 'dailySavedAgTurns',
    wastedTokens: 'dailyWastedTokens', wastedCredits: 'dailyWastedCredits',
    wastedQuotaPct: 'dailyWastedQuotaPct', agLossTokens: 'dailyAgLossTokens',
    wastedCalls: 'dailyWastedCalls',
  };
  const weeklyUsage = {
    successCalls: 0, savedAgTokens: 0, savedAgTurns: 0,
    wastedTokens: 0, wastedCredits: 0, wastedQuotaPct: 0, wastedCalls: 0, agLossTokens: 0,
    wastedByChannel: makeWasteChannels(),
  };
  for (const [day, bucket] of dailyUsage) {
    for (const [field, ledgerField] of Object.entries(fields)) {
      // The persisted aggregate can include attempts already evicted from recent.
      bucket[field] = Math.max(bucket[field], nonnegative(ledger?.[ledgerField]?.[day]));
      weeklyUsage[field] += bucket[field];
    }
    if (ledger?.dailyWastedByChannel?.[day]) {
      mergeWasteChannels(bucket.wastedByChannel, ledger.dailyWastedByChannel[day]);
    }
    sumWasteChannels(weeklyUsage.wastedByChannel, bucket.wastedByChannel);
    weeklyUsage.successCalls += Math.max(bucket.successCalls, bucket.savedAgTurns);
  }
  const todayUsage = dailyUsage.get(todayKey);
  const { savedAgTokens: todaySavedAgTokens, savedAgTurns: todaySavedAgTurns } = todayUsage;
  const { savedAgTokens: weeklySavedAgTokens, savedAgTurns: weeklySavedAgTurns } = weeklyUsage;
  const yieldPct = (successful, wasted) => successful + wasted > 0
    ? Math.round(100 * successful / (successful + wasted)) : 0;
  const latestTraceWithSavings = (traces || []).find((t) => t?.savings) || null;
  const latestLedgerRun = (ledger?.recent || [])[0] || null;
  const latestRunSavings = latestTraceWithSavings?.savings
    ? {
        route: latestTraceWithSavings.hitRoute || latestTraceWithSavings.savings.route,
        taskLabel: latestTraceWithSavings.taskLabel,
        subagentTokens: latestTraceWithSavings.savings.subagentTokens,
        cachedInputTokens: latestTraceWithSavings.savings.cachedInputTokens || 0,
        subagentCostLabel: latestTraceWithSavings.savings.subagentCostLabel,
        savedAgTokens: latestTraceWithSavings.savings.netSavedAgTokens ?? latestTraceWithSavings.savings.savedAgTokens ?? 0,
        grossSavedAgTokens: latestTraceWithSavings.savings.savedAgTokens || 0,
        netSavedAgTokens: latestTraceWithSavings.savings.netSavedAgTokens ?? latestTraceWithSavings.savings.savedAgTokens ?? 0,
        savedAgTurns: latestTraceWithSavings.savings.savedAgTurns,
        wastedChannelSummary: latestTraceWithSavings.savings.wastedChannelSummary || '',
        agOrchestrationLossTokens: latestTraceWithSavings.savings.agOrchestrationLossTokens || 0,
        ok: Boolean(latestTraceWithSavings.ok),
      }
    : latestLedgerRun
      ? (() => {
          const fallbackSaved = latestLedgerRun.ok
            ? Math.max(0, Math.round(effectiveUsageTokens(latestLedgerRun) * 1.15) - 350)
            : 0;
          const netSaved = latestLedgerRun.savedAgTokens || fallbackSaved;
          return {
            route: latestLedgerRun.route,
            taskLabel: latestLedgerRun.model,
            subagentTokens: (latestLedgerRun.inputTokens || 0) + (latestLedgerRun.outputTokens || 0),
            cachedInputTokens: latestLedgerRun.cachedInputTokens || 0,
            subagentCostLabel:
              latestLedgerRun.subagentCostLabel ||
              (latestLedgerRun.estimatedCredits > 0 ? `${latestLedgerRun.estimatedCredits} 积分` : '免费 ¥0'),
            savedAgTokens: netSaved,
            grossSavedAgTokens: netSaved,
            netSavedAgTokens: netSaved,
            savedAgTurns: latestLedgerRun.savedAgTurns || (latestLedgerRun.ok ? 1 : 0),
            wastedChannelSummary: '',
            agOrchestrationLossTokens: latestLedgerRun.agOrchestrationLossTokens || 0,
            ok: Boolean(latestLedgerRun.ok),
          };
        })()
      : null;

  const masterChannel = normalizeMasterChannel(config?.masterChannel);
  return {
    masterChannel,
    masterLabel: MASTER_CHANNEL_LABELS[masterChannel] || 'Antigravity',
    weeklyTotalCalls,
    weeklySuccessCalls,
    weeklyFreeCalls,
    weeklyPaidCalls,
    weeklyCodexCalls,
    freeSharePct,
    estimatedCreditsSaved: Number(estimatedCreditsSaved.toFixed(2)),
    weeklySavedAgTokens,
    weeklySavedAgTurns,
    todaySavedAgTokens,
    todaySavedAgTurns,
    todayWastedTokens: todayUsage.wastedTokens,
    todayWastedCredits: Number(todayUsage.wastedCredits.toFixed(4)),
    todayWastedQuotaPct: Number(todayUsage.wastedQuotaPct.toFixed(2)),
    todayWastedCalls: todayUsage.wastedCalls,
    todayAgLossTokens: todayUsage.agLossTokens,
    todayWastedByChannel: todayUsage.wastedByChannel,
    weeklyWastedTokens: weeklyUsage.wastedTokens,
    weeklyWastedCredits: Number(weeklyUsage.wastedCredits.toFixed(4)),
    weeklyWastedQuotaPct: Number(weeklyUsage.wastedQuotaPct.toFixed(2)),
    weeklyWastedCalls: weeklyUsage.wastedCalls,
    weeklyAgLossTokens: weeklyUsage.agLossTokens,
    weeklyWastedByChannel: weeklyUsage.wastedByChannel,
    // 净省 AG：成功净省减去失败带来的主 Agent 编排损耗（不再把免费池/子代理自身消耗的 token 1:1 扣在 AG 头上）
    netSavedAgTokens: Math.max(0, todaySavedAgTokens - todayUsage.agLossTokens),
    weeklyNetSavedAgTokens: Math.max(0, weeklySavedAgTokens - weeklyUsage.agLossTokens),
    signedNetSavedAgTokens: todaySavedAgTokens - todayUsage.agLossTokens,
    weeklySignedNetSavedAgTokens: weeklySavedAgTokens - weeklyUsage.agLossTokens,
    effectiveYieldPct: yieldPct(todayUsage.successCalls, todayUsage.wastedCalls),
    weeklyEffectiveYieldPct: yieldPct(weeklyUsage.successCalls, weeklyUsage.wastedCalls),
    latestRunSavings,
    avgDurationMs: durCount > 0 ? Math.round(durSum / durCount) : null,
    avgTtftMs: ttftCount > 0 ? Math.round(ttftSum / ttftCount) : null,
    fastestModel,
    modelLatencies,
  };
}

export function getBuiltInProfiles() {
  const sprintCfg = createDefaultConfig();
  sprintCfg.activeProfileId = 'sprint-full';

  const freeCfg = createDefaultConfig();
  freeCfg.activeProfileId = 'free-daily';
  freeCfg.enabled = true;
  freeCfg.budgetMode = 'free-only';
  freeCfg.channels.codex.enabled = false;
  freeCfg.tasks = [
    {
      id: 'light-text',
      name: '摘要、简单提取、短翻译、轻量阅读',
      description: '全免费链路：Hy4 免费档优先，Kilo 直连兜底',
      timeoutPreset: 'fast',
      timeouts: { ...TIMEOUT_PRESETS.fast },
      chain: [
        'codebuddy/hy4flash-free',
        'our-free-model/meta/muse-ember-1.1:free',
        'our-free-model/nvidia/nemotron-3.5-lightning:free',
        'our-free-model/nvidia/nemotron-3.5-super-vl:free',
      ],
    },
    {
      id: 'light-code',
      name: '轻量代码阅读、快速小改、常规脚本',
      description: '零费用代码链路：EAC Laguna / Kilo Flint + Hy4 免费档',
      timeoutPreset: 'coding',
      timeouts: { ...TIMEOUT_PRESETS.coding },
      chain: [
        'our-free-model/poolside/laguna-xs-2.1',
        'our-free-model/recursive/flint-v1.1:free',
        'codebuddy/hy4flash-free',
        'our-free-model/meta/muse-ember-1.1:free',
      ],
    },
    {
      id: 'standard-code',
      name: '常规编码、局部重构、补测试、跨字段核对',
      description: '零费用工程链路：EAC Step-5 / Laguna + Kilo Flint',
      timeoutPreset: 'coding',
      timeouts: { ...TIMEOUT_PRESETS.coding },
      chain: [
        'our-free-model/stepfun-ai/step-5-preview',
        'our-free-model/poolside/laguna-xs-2.1',
        'our-free-model/recursive/flint-v1.1:free',
        'codebuddy/hy4flash-free',
      ],
    },
    {
      id: 'analysis',
      name: '多约束分析、方案拆解与对比',
      description: '零费用推理：EAC Mistral Large 4 / Nemotron Ultra',
      timeoutPreset: 'coding',
      timeouts: { ...TIMEOUT_PRESETS.coding },
      chain: [
        'our-free-model/mistralai/mistral-large-4-1t-a52b',
        'our-free-model/nvidia/nemotron-3-ultra-550b-a55b',
        'our-free-model/nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
        'codebuddy/hy4flash-free',
      ],
    },
    {
      id: 'complex-code',
      name: '多文件改动、疑难缺陷定位、复杂重构与架构设计',
      description: '零费用复杂工程：EAC Kimi K3.1 / Step-5 + Kilo Flint',
      timeoutPreset: 'slow',
      timeouts: { ...TIMEOUT_PRESETS.slow },
      chain: [
        'our-free-model/moonshotai/kimi-k3.1-pro',
        'our-free-model/stepfun-ai/step-5-preview',
        'our-free-model/recursive/flint-v1.1:free',
        'our-free-model/nvidia/nemotron-3-ultra-550b-a55b:free',
      ],
    },
    {
      id: 'long-doc',
      name: '长文档综合、多材料比对、复杂办公交付',
      description: '零费用长文档：EAC Mistral / Kimi + MiniMax 账号免费档',
      timeoutPreset: 'slow',
      timeouts: { ...TIMEOUT_PRESETS.slow },
      chain: [
        'our-free-model/mistralai/mistral-large-4-1t-a52b',
        'our-free-model/moonshotai/kimi-k3.1-pro',
        'minimax/MiniMax-M3.1-Flash',
        'codebuddy/hy4flash-free',
      ],
    },
    {
      id: 'vision',
      name: '看截图、图表、界面理解、图文分析',
      description: '零费用视觉：Kilo / EAC Super VL 免费模型',
      timeoutPreset: 'coding',
      timeouts: { ...TIMEOUT_PRESETS.coding },
      chain: [
        'our-free-model/nvidia/nemotron-3.5-super-vl:free',
        'our-free-model/nvidia/nemotron-3.5-super-vl-120b-a12b',
        'our-free-model/thinkingmachines/inkling-2-small',
        'codebuddy/hy4flash-free',
      ],
    },
  ];

  const balancedCfg = createDefaultConfig();
  balancedCfg.activeProfileId = 'balanced-cb';
  balancedCfg.enabled = true;
  balancedCfg.budgetMode = 'low-cost';
  balancedCfg.channels.codex.enabled = false;

  const offlineCfg = createDefaultConfig();
  offlineCfg.activeProfileId = 'offline-solo';
  offlineCfg.enabled = false;
  offlineCfg.budgetMode = 'free-only';

  const catDragonCfg = createDefaultConfig();
  catDragonCfg.activeProfileId = 'cat-rides-dragon';
  catDragonCfg.enabled = true;
  catDragonCfg.autoDelegate = true;
  catDragonCfg.budgetMode = 'all';
  catDragonCfg.quotaPolicy = { ...createDefaultQuotaPolicy(), enabled: false };
  catDragonCfg.channels.codex.enabled = true;
  catDragonCfg.channels.codebuddy.enabled = false;
  catDragonCfg.channels['free-api'].enabled = false;
  catDragonCfg.channels['ofm-kilo'].enabled = false;
  catDragonCfg.channels['ofm-eac'].enabled = false;
  catDragonCfg.channels['ofm-minimax'].enabled = false;
  catDragonCfg.tasks = [
    {
      id: 'light-text',
      name: '摘要、简单提取、短翻译、轻量阅读',
      description: '猫骑龙：Antigravity 全权派发给 Codex（轻量优先 Luna）',
      budgetPolicy: 'all',
      isCore: false,
      routeHints: normalizeRouteHints(null, 'light-text'),
      timeoutPreset: 'fast',
      timeouts: { ...TIMEOUT_PRESETS.fast },
      chain: ['codex/gpt-6-luna', 'codex/gpt-6.2-sol', 'codex/gpt-6.1-sol'],
    },
    {
      id: 'light-code',
      name: '轻量代码阅读、快速小改、常规脚本',
      description: '猫骑龙：Codex 轻量快速编码链路',
      budgetPolicy: 'all',
      isCore: false,
      routeHints: normalizeRouteHints(null, 'light-code'),
      timeoutPreset: 'coding',
      timeouts: { ...TIMEOUT_PRESETS.coding },
      chain: ['codex/gpt-6-luna', 'codex/gpt-6.2-sol', 'codex/gpt-6.3-astra'],
    },
    {
      id: 'standard-code',
      name: '常规编码、局部重构、补测试、跨字段核对',
      description: '猫骑龙：Codex 主力 Sol + 旗舰 Astra 兜底',
      budgetPolicy: 'all',
      isCore: true,
      routeHints: normalizeRouteHints(null, 'standard-code'),
      timeoutPreset: 'coding',
      timeouts: { ...TIMEOUT_PRESETS.coding },
      chain: ['codex/gpt-6.2-sol', 'codex/gpt-6.3-astra', 'codex/gpt-6.1-sol', 'codex/gpt-6-luna'],
    },
    {
      id: 'analysis',
      name: '多约束分析、方案拆解与对比',
      description: '猫骑龙：Codex 旗舰 Astra / Sol 深度分析',
      budgetPolicy: 'all',
      isCore: false,
      routeHints: normalizeRouteHints(null, 'analysis'),
      timeoutPreset: 'coding',
      timeouts: { ...TIMEOUT_PRESETS.coding },
      chain: ['codex/gpt-6.3-astra', 'codex/gpt-6.2-sol', 'codex/gpt-6.2-astra'],
    },
    {
      id: 'complex-code',
      name: '多文件改动、疑难缺陷定位、复杂重构与架构设计',
      description: '猫骑龙：Codex 旗舰 GPT-6.3-Astra 全权攻坚',
      budgetPolicy: 'all',
      isCore: true,
      routeHints: normalizeRouteHints(null, 'complex-code'),
      timeoutPreset: 'slow',
      timeouts: { ...TIMEOUT_PRESETS.slow },
      chain: ['codex/gpt-6.3-astra', 'codex/gpt-6.2-astra', 'codex/gpt-6.2-sol', 'codex/gpt-6.1-sol'],
    },
    {
      id: 'long-doc',
      name: '长文档综合、多材料比对、复杂办公交付',
      description: '猫骑龙：Codex 500K Sol / 旗舰 Astra 长程交付',
      budgetPolicy: 'all',
      isCore: false,
      routeHints: normalizeRouteHints(null, 'long-doc'),
      timeoutPreset: 'slow',
      timeouts: { ...TIMEOUT_PRESETS.slow },
      chain: ['codex/gpt-6.2-sol', 'codex/gpt-6.3-astra', 'codex/gpt-6.1-sol'],
    },
    {
      id: 'vision',
      name: '看截图、图表、界面理解、图文分析',
      description: '猫骑龙：Codex Terra 视觉专精 + Astra 兜底',
      budgetPolicy: 'all',
      isCore: false,
      routeHints: normalizeRouteHints(null, 'vision'),
      timeoutPreset: 'coding',
      timeouts: { ...TIMEOUT_PRESETS.coding },
      chain: ['codex/gpt-6.1-terra', 'codex/gpt-6.3-astra', 'codex/gpt-6.2-sol'],
    },
  ];

  const codexMasterCfg = createDefaultConfig();
  codexMasterCfg.activeProfileId = 'codex-master';
  codexMasterCfg.enabled = true;
  codexMasterCfg.autoDelegate = true;
  codexMasterCfg.budgetMode = 'all';
  codexMasterCfg.masterChannel = 'codex';
  codexMasterCfg.roiThreshold = 'aggressive';
  codexMasterCfg.selfBlock = true;
  codexMasterCfg.tasks = codexMasterCfg.tasks.map((t) => {
    const nonCodex = (t.chain || []).filter((r) => !r.startsWith('codex/'));
    const flagshipCodex = (t.chain || []).filter((r) => r === 'codex/gpt-6.3-astra');
    return {
      ...t,
      chain: [...nonCodex, ...(flagshipCodex.length ? flagshipCodex : ['codex/gpt-6.3-astra'])],
    };
  });

  const dshMasterCfg = createDefaultConfig();
  dshMasterCfg.activeProfileId = 'dsh-master';
  dshMasterCfg.enabled = true;
  dshMasterCfg.autoDelegate = true;
  dshMasterCfg.budgetMode = 'all';
  dshMasterCfg.masterChannel = 'dsh';
  dshMasterCfg.roiThreshold = 'coarse';
  dshMasterCfg.selfBlock = true;
  dshMasterCfg.tasks = dshMasterCfg.tasks.map((t) => {
    const nonDsh = (t.chain || []).filter((r) => !r.startsWith('our-free-model/') && !r.startsWith('minimax/'));
    const dshTail = (t.chain || []).filter((r) => r.startsWith('our-free-model/') || r.startsWith('minimax/'));
    return {
      ...t,
      chain: [...nonDsh, ...dshTail],
    };
  });

  return [
    {
      id: 'cat-rides-dragon',
      name: '猫骑龙模式（AG × Codex 全权）',
      description: '默认自动协同开启，全权由 Antigravity 派发全部 7 类任务给 Codex 巨龙（6.3-Astra / 6.2-Sol / Terra / Luna）',
      builtin: true,
      config: catDragonCfg,
    },
    {
      id: 'codex-master',
      name: 'Codex 主控（保 5h 窗口）',
      description: 'Codex 作为主控极度激进外包，读文档/初稿全压给 CB 双号 + 免费池，同源降权并强制开启防递归隔离',
      builtin: true,
      config: codexMasterCfg,
    },
    {
      id: 'dsh-master',
      name: 'DSH 主控（反向粗粒度外包）',
      description: '极端断粮/免费主控模式：禁用复杂细拆，整包甩给 CB 高档位或 Codex 余量处理',
      builtin: true,
      config: dshMasterCfg,
    },
    {
      id: 'free-daily',
      name: '日常白嫖模式',
      description: '零费用优先，关闭 Codex，全部 7 类任务均配免费兜底不留空洞',
      builtin: true,
      config: freeCfg,
    },
    {
      id: 'balanced-cb',
      name: '稳健低倍率（CodeBuddy 主力）',
      description: '默认停用 Codex 省 GPT 额度，以 CodeBuddy ≤×0.35 + OFM 免费池为主',
      builtin: true,
      config: balancedCfg,
    },
    {
      id: 'sprint-full',
      name: '冲刺全开模式',
      description: 'Codex + CodeBuddy + DSH OFM 全渠道启用，高难工程直达最强档',
      builtin: true,
      config: sprintCfg,
    },
    {
      id: 'offline-solo',
      name: '纯离线 / 单兵模式',
      description: '关闭多 Agent 协作总开关，仅由 Antigravity 主 Agent 独立处理',
      builtin: true,
      config: offlineCfg,
    },
  ];
}

export function loadCustomProfiles(profilesPath = DEFAULT_PROFILES_PATH) {
  try {
    if (fs.existsSync(profilesPath)) {
      const parsed = JSON.parse(fs.readFileSync(profilesPath, 'utf8'), omitApiKey);
      if (Array.isArray(parsed?.profiles)) return parsed.profiles;
    }
  } catch {
    // Ignore corrupt file.
  }
  return [];
}

export function listAllProfiles(profilesPath = DEFAULT_PROFILES_PATH) {
  return [...getBuiltInProfiles(), ...loadCustomProfiles(profilesPath)];
}

export function saveCustomProfile({ name, description = '', config }, profilesPath = DEFAULT_PROFILES_PATH) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('预设名称不能为空');
  const existing = loadCustomProfiles(profilesPath);
  const id = `custom-${Date.now()}`;
  const snapshot = JSON.parse(JSON.stringify(config, omitApiKey));
  snapshot.activeProfileId = id;
  const entry = {
    id,
    name: cleanName.slice(0, 32),
    description: String(description || '').trim().slice(0, 80) || '用户自定义场景快照',
    builtin: false,
    savedAt: new Date().toISOString(),
    config: snapshot,
  };
  const next = [entry, ...existing].slice(0, 20);
  atomicWrite(profilesPath, `${JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), profiles: next }, null, 2)}\n`);
  return entry;
}

export function deleteCustomProfile(profileId, profilesPath = DEFAULT_PROFILES_PATH) {
  if (getBuiltInProfiles().some((p) => p.id === profileId)) {
    throw new Error('内置预设不可删除');
  }
  const existing = loadCustomProfiles(profilesPath);
  const next = existing.filter((p) => p.id !== profileId);
  atomicWrite(profilesPath, `${JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), profiles: next }, null, 2)}\n`);
  return next.length !== existing.length;
}

export function applyProfileById(
  profileId,
  {
    configPath = DEFAULT_CONFIG_PATH,
    teamMdPath = DEFAULT_TEAM_MD_PATH,
    profilesPath = DEFAULT_PROFILES_PATH,
    persist = true,
    preserveModelToggles = true,
    beforePersist = null,
  } = {},
) {
  const profile = listAllProfiles(profilesPath).find((p) => p.id === profileId);
  if (!profile) throw new Error(`未找到预设：${profileId}`);

  const buildMerged = (current) => {
    const nextCfg = JSON.parse(JSON.stringify(profile.config));
    const policy = nextCfg.codexPolicy;
    const defaultPolicy = createDefaultCodexPolicy();
    const overrides = Object.fromEntries(
      Object.entries(policy || {}).filter(([key, value]) => !profile.builtin || value !== defaultPolicy[key]),
    );
    nextCfg.codexPolicy = { ...current.codexPolicy, ...overrides };
    nextCfg.draining = current.draining === true;
    nextCfg.activeProfileId = profile.id;

    // P0-A: preserve user's manual single-model disabled toggles & extra synced/scanned models when switching built-in profiles
    if (preserveModelToggles && profile.builtin && Array.isArray(current.models)) {
      nextCfg.freeApiProviders = current.freeApiProviders;
      const curById = new Map(current.models.map((m) => [m.id, m]));
      const nextIds = new Set();
      nextCfg.models = nextCfg.models.map((m) => {
        nextIds.add(m.id);
        const cur = curById.get(m.id);
        return cur ? { ...m, enabled: cur.enabled === true } : m;
      });
      for (const cur of current.models) {
        if (!nextIds.has(cur.id)) nextCfg.models.push(cur);
      }
    }
    return nextCfg;
  };

  if (!persist) {
    const current = loadConfig(configPath);
    return { profile, config: buildMerged(current), blocked: null };
  }
  let blocked = null;
  const config = mutateConfigLocked(
    (current) => {
      const merged = buildMerged(current);
      if (typeof beforePersist === 'function') {
        const check = beforePersist(merged, current);
        if (check) {
          blocked = check;
          return false;
        }
      }
      return merged;
    },
    { configPath, teamMdPath, syncMarkdown: true },
  );
  return { profile, config, blocked };
}

export function validateAndNormalizeImportedConfig(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch (err) {
      throw new Error(`JSON 解析失败：${err.message}`);
    }
  }
  if (!obj || typeof obj !== 'object') {
    throw new Error('导入内容必须为 JSON 对象');
  }
  // Support both raw team-config.json AND exported bundle { config, customProfiles }
  obj = JSON.parse(JSON.stringify(obj, omitApiKey));
  const cfg = obj.config && typeof obj.config === 'object' ? obj.config : obj;
  if (!cfg.channels || typeof cfg.channels !== 'object') {
    throw new Error('配置缺少有效的 channels 字段');
  }
  if (!Array.isArray(cfg.models) || cfg.models.length === 0) {
    throw new Error('配置缺少有效的 models 数组');
  }
  if (!Array.isArray(cfg.tasks)) {
    throw new Error('配置缺少有效的 tasks 数组');
  }
  const validModes = new Set(['all', 'free-only', 'low-cost']);
  const base = createDefaultConfig();
  const normalized = {
    version: 1,
    enabled: Boolean(cfg.enabled),
    autoDelegate: cfg.autoDelegate !== false,
    draining: false,
    budgetMode: validModes.has(cfg.budgetMode) ? cfg.budgetMode : 'all',
    masterChannel: normalizeMasterChannel(cfg.masterChannel),
    roiThreshold: normalizeRoiThreshold(cfg.roiThreshold),
    selfBlock: cfg.selfBlock !== false,
    activeProfileId: cfg.activeProfileId || 'imported',
    quotaPolicy: normalizeQuotaPolicy(cfg.quotaPolicy),
    codexPolicy: { ...createDefaultCodexPolicy(), ...(cfg.codexPolicy || {}) },
    redactionPolicy: { ...createDefaultRedactionPolicy(), ...(cfg.redactionPolicy || {}) },
    contextPolicy: { ...createDefaultContextPolicy(), ...(cfg.contextPolicy || {}) },
    envelopePolicy: { ...createDefaultEnvelopePolicy(), ...(cfg.envelopePolicy || {}) },
    routingPolicy: { ...createDefaultRoutingPolicy(), ...(cfg.routingPolicy || {}) },
    updatedAt: new Date().toISOString(),
    channels: { ...base.channels, ...cfg.channels },
    freeApiProviders: cfg.freeApiProviders,
    models: cfg.models,
    tasks: cfg.tasks.map((t) => ({ ...t, routeHints: normalizeRouteHints(t.routeHints, t.id) })),
  };
  const customProfiles = Array.isArray(obj.customProfiles)
    ? obj.customProfiles.filter((p) => p && !p.builtin && p.id && p.name && p.config)
    : null;
  return { config: normalizeFreeApiConfig(normalized), customProfiles };
}
