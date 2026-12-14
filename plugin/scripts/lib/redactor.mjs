// High-precision outbound prompt secret redactor & safe local restorer.
// Patterns curated from gitleaks / trufflehog rules to avoid false positives on normal code.

const SECRET_RULES = [
  {
    name: 'PRIVATE_KEY',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    wholeMatch: true,
  },
  {
    name: 'API_KEY',
    regex: /\b(?:sk-proj-|sk-ant-api\d*-|sk-live-|sk-test-|sk-or-v1-|sk-)[A-Za-z0-9_\-]{16,}\b/g,
    wholeMatch: true,
  },
  {
    name: 'GH_TOKEN',
    regex: /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    wholeMatch: true,
  },
  {
    name: 'AWS_KEY',
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g,
    wholeMatch: true,
  },
  {
    name: 'GCP_KEY',
    regex: /\bAIza[0-9A-Za-z\-_]{35}\b/g,
    wholeMatch: true,
  },
  {
    name: 'BOT_TOKEN',
    regex: /\bxox[baprs]-[0-9A-Za-z\-]{10,}\b/g,
    wholeMatch: true,
  },
  {
    name: 'JWT',
    regex: /\beyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\b/g,
    wholeMatch: true,
  },
  {
    name: 'BEARER',
    regex: /(\bBearer\s+)([A-Za-z0-9\-._~+/=]{16,})/gi,
    prefixGroup: 1,
    secretGroup: 2,
  },
  {
    name: 'URI_PASS',
    regex: /((?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]+:)([^@\s/]{6,})(@)/gi,
    prefixGroup: 1,
    secretGroup: 2,
    suffixGroup: 3,
  },
  {
    name: 'ENV_SECRET',
    regex: /^(\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET|PASSWORD|PASSWD|DB_PASS|TOKEN)[A-Z0-9_]*\s*[:=]\s*["']?)([^"'\r\n#]{8,})(["']?)/gim,
    prefixGroup: 1,
    secretGroup: 2,
    suffixGroup: 3,
  },
];

const PII_RULES = [
  {
    name: 'EMAIL',
    regex: /\b[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}\b/g,
    wholeMatch: true,
  },
  {
    name: 'CN_PHONE',
    regex: /(?<!\d)1[3-9]\d{9}(?!\d)/g,
    wholeMatch: true,
  },
];

function isAlreadyPlaceholder(val) {
  const s = String(val || '').trim();
  if (!s) return true;
  if (/^\[REDACTED_[A-Z0-9_]+\]$/.test(s)) return true;
  if (/^\$\{[^}]+\}$/.test(s) || /^\$[A-Z_][A-Z0-9_]*$/.test(s) || /^<[A-Z0-9_\-\s]+>$/.test(s)) return true;
  if (/^(?:process\.env\.|os\.environ|os\.getenv|import\.meta\.env\.|\$env:)/i.test(s)) return true;
  if (/^(?:your[_-]|changeme|example|placeholder|dummy|test[_-]key|xxxx+)/i.test(s)) return true;
  return false;
}

export function createDefaultRedactionPolicy() {
  return {
    enabled: true,
    scope: 'all', // 'all' | 'free-public-only'
    restoreOnReturn: true,
    redactPii: false,
  };
}

export function shouldRedactChannel(policy, channel) {
  const p = { ...createDefaultRedactionPolicy(), ...(policy || {}) };
  if (!p.enabled) return false;
  if (p.scope === 'free-public-only') {
    return ['free-api', 'ofm-kilo', 'ofm-eac', 'ofm-minimax', 'direct-kilo', 'local-ofm-gateway', 'ofm'].includes(channel);
  }
  return true;
}

export function redactText(input, { redactPii = false } = {}) {
  let text = String(input ?? '');
  const occupied = new Set(Array.from(
    text.matchAll(/[\[【]\s*(REDACTED_[A-Z0-9_]+)\s*[\]】]/g),
    (match) => match[1],
  ));
  const valueToPlaceholder = new Map();
  const placeholderToValue = new Map();
  const categoryCounts = {};
  let seq = 0;

  const register = (category, secret) => {
    if (isAlreadyPlaceholder(secret)) return null;
    const existing = valueToPlaceholder.get(secret);
    if (existing) return existing;
    let tag;
    do {
      tag = `REDACTED_${category}_${++seq}`;
    } while (occupied.has(tag));
    const token = `[${tag}]`;
    valueToPlaceholder.set(secret, token);
    placeholderToValue.set(token, secret);
    categoryCounts[category] = (categoryCounts[category] || 0) + 1;
    return token;
  };

  const rules = redactPii ? [...SECRET_RULES, ...PII_RULES] : SECRET_RULES;
  for (const rule of rules) {
    text = text.replace(rule.regex, (...args) => {
      if (rule.wholeMatch) {
        const secret = args[0];
        const token = register(rule.name, secret);
        return token ?? secret;
      }
      const prefix = args[rule.prefixGroup] ?? '';
      const secret = args[rule.secretGroup] ?? '';
      const suffix = rule.suffixGroup ? (args[rule.suffixGroup] ?? '') : '';
      const token = register(rule.name, secret);
      return token ? `${prefix}${token}${suffix}` : args[0];
    });
  }

  return {
    text,
    count: placeholderToValue.size,
    categories: categoryCounts,
    map: Object.fromEntries(placeholderToValue.entries()),
  };
}

export function restoreText(output, map) {
  let text = String(output ?? '');
  if (!map || typeof map !== 'object') return text;
  // Sort longest placeholders first; tolerate optional spaces or full-width brackets reformatted by LLMs.
  const entries = Object.entries(map).sort((a, b) => b[0].length - a[0].length);
  for (const [placeholder, original] of entries) {
    const inner = placeholder.slice(1, -1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tolerantRe = new RegExp(`[\\[【]\\s*${inner}\\s*[\\]】]`, 'g');
    text = text.replace(tolerantRe, () => original);
  }
  return text;
}
