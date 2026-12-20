// Multi-host panel transport bridge:
// 1. Standalone local HTTP fallback (/api/rpc)
// 2. Standard MCP Apps (io.modelcontextprotocol/ui via @modelcontextprotocol/ext-apps)
// 3. OpenAI Apps SDK / Codex Skybridge (window.openai)

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const MAX_UNWRAP_DEPTH = 4;

export function isDashboardSnapshot(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (!obj.config || typeof obj.config !== 'object') return false;
  if (!Array.isArray(obj.config.tasks) || !Array.isArray(obj.config.models)) return false;
  if (!obj.quotas || typeof obj.quotas !== 'object') return false;
  if (!obj.quotas.ofm || typeof obj.quotas.ofm !== 'object') return false;
  if (!obj.summary || typeof obj.summary !== 'object') return false;
  return true;
}

export function detectHttpFallback(
  win = typeof window !== 'undefined' ? window : null,
  doc = typeof document !== 'undefined' ? document : null,
) {
  if (!win) return false;
  try {
    if (win.self !== win.top) return false;
    if (!/^https?:$/i.test(win.location?.protocol || '')) return false;
    const httpMarker = doc?.querySelector?.('meta[name="nagi-panel-http-mode"]')?.content;
    if (httpMarker === '1') return true;
    const host = String(win.location?.hostname || '').toLowerCase();
    return LOOPBACK_HOSTS.has(host);
  } catch {
    return false;
  }
}

export function hasOpenAiBridge(win = typeof window !== 'undefined' ? window : null) {
  return Boolean(win && win.openai && typeof win.openai.callTool === 'function');
}

function makeErrorEnvelope(candidate) {
  return {
    isError: true,
    content: Array.isArray(candidate?.content) && candidate.content.length > 0
      ? candidate.content
      : [{ type: 'text', text: String(candidate?.error?.message || candidate?.error || candidate?.message || '服务端操作失败') }],
    ...(candidate?.structuredContent ? { structuredContent: candidate.structuredContent } : {}),
  };
}

export function normalizeOpenAiToolResult(raw, depth = 0) {
  if (depth > MAX_UNWRAP_DEPTH) {
    return { isError: true, content: [{ type: 'text', text: '宿主返回嵌套过深，无法解析' }] };
  }
  if (raw == null) {
    return { content: [{ type: 'text', text: '' }] };
  }
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return normalizeOpenAiToolResult(parsed, depth + 1);
      }
    } catch {}
    return { content: [{ type: 'text', text: raw }] };
  }
  if (typeof raw !== 'object') {
    return { content: [{ type: 'text', text: String(raw) }] };
  }

  // Always propagate explicit error envelopes first
  if (raw.isError === true) {
    return makeErrorEnvelope(raw);
  }

  // Unwrap nested `result` BEFORE trusting outer empty/generic `content`
  if (raw.result !== undefined) {
    const inner = normalizeOpenAiToolResult(raw.result, depth + 1);
    if (inner?.isError === true) return inner;
    if (inner?.structuredContent && typeof inner.structuredContent === 'object') {
      return inner;
    }
    if (Array.isArray(inner?.content) && inner.content.length > 0) {
      return inner;
    }
    if (raw.result && typeof raw.result === 'object' && !Array.isArray(raw.result)) {
      return {
        content: Array.isArray(raw.content) && raw.content.length > 0 ? raw.content : [{ type: 'text', text: 'OK' }],
        structuredContent: raw.result,
      };
    }
    return inner;
  }

  if (raw.error) {
    return makeErrorEnvelope(raw);
  }

  if (raw.structuredContent && typeof raw.structuredContent === 'object') {
    return raw;
  }

  if (Array.isArray(raw.content)) {
    return raw;
  }

  if (!Array.isArray(raw)) {
    return {
      content: [{ type: 'text', text: 'OK' }],
      structuredContent: raw,
    };
  }

  return { content: [{ type: 'text', text: JSON.stringify(raw) }] };
}

export function extractInitialOpenAiState(win = typeof window !== 'undefined' ? window : null) {
  const oa = win?.openai;
  if (!oa || typeof oa !== 'object') return null;
  const meta = oa.toolResponseMetadata;
  const candidates = [
    oa.toolOutput,
    meta?.structuredContent,
    meta?.mcp_tool_result?.structuredContent,
    meta?.mcp_tool_result,
    meta?.call_tool_result?.structuredContent,
    meta?.call_tool_result,
  ];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    if (candidate.structuredContent && isDashboardSnapshot(candidate.structuredContent)) {
      return candidate.structuredContent;
    }
    if (isDashboardSnapshot(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function connectHostBridge({
  app,
  win = typeof window !== 'undefined' ? window : null,
  doc = typeof document !== 'undefined' ? document : null,
  mcpConnectTimeoutMs = 1200,
} = {}) {
  if (detectHttpFallback(win, doc)) {
    return { mode: 'http', hostCaps: {}, hostContext: null, connectError: null };
  }

  const openaiBefore = hasOpenAiBridge(win);
  let mcpConnected = false;
  let mcpError = null;
  let timedOut = false;

  if (app && typeof app.connect === 'function') {
    let timer = null;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    try {
      const timeout = openaiBefore ? Math.min(mcpConnectTimeoutMs, 800) : mcpConnectTimeoutMs;
      const connectPromise = app.connect(undefined, controller ? { signal: controller.signal } : undefined);
      await Promise.race([
        connectPromise.then(() => {
          if (!timedOut) mcpConnected = true;
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            try { controller?.abort(); } catch {}
            reject(new Error('MCP Apps 宿主握手超时'));
          }, timeout);
        }),
      ]);
    } catch (err) {
      mcpError = err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  const openaiAfter = hasOpenAiBridge(win);

  if (mcpConnected) {
    const hostCaps = app.getHostCapabilities?.() || {};
    const explicitServerTools = Boolean(hostCaps?.serverTools);
    const serverToolsDisabled = hostCaps?.serverTools === false;
    if (serverToolsDisabled || (!explicitServerTools && openaiAfter)) {
      try { await app.close?.(); } catch {}
      const openaiPostClose = hasOpenAiBridge(win);
      if (openaiPostClose) {
        return {
          mode: 'openai',
          hostCaps: { openaiBridge: true, displayMode: win.openai.displayMode || 'inline' },
          hostContext: { theme: win.openai.theme || null },
          connectError: null,
        };
      }
      return {
        mode: 'disconnected',
        hostCaps,
        hostContext: app.getHostContext?.() || null,
        connectError: new Error('宿主不支持 MCP 工具调用且未提供 OpenAI 桥接'),
      };
    }
    return {
      mode: 'mcp-app',
      hostCaps,
      hostContext: app.getHostContext?.() || null,
      connectError: null,
    };
  }

  // Close stale/pending MCP connection so a late handshake cannot hijack state
  if (app && typeof app.close === 'function') {
    try { await app.close(); } catch {}
  }

  if (hasOpenAiBridge(win)) {
    return {
      mode: 'openai',
      hostCaps: { openaiBridge: true, displayMode: win.openai.displayMode || 'inline' },
      hostContext: { theme: win.openai.theme || null },
      connectError: null,
    };
  }

  return {
    mode: 'disconnected',
    hostCaps: {},
    hostContext: null,
    connectError: mcpError || new Error('未检测到可用的 MCP Apps 或 OpenAI 宿主桥接'),
  };
}
