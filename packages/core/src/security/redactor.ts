import crypto from 'node:crypto';

export interface RedactionResult {
  redacted: string;
  count: number;
  rules: string[];
}

const LAYER1_PATTERNS: Array<{ id: string; regex: RegExp }> = [
  { id: 'PEM_PRIVATE_KEY', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z ]*PRIVATE KEY-----/g },
  { id: 'OPENAI_KEY', regex: /sk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g },
  { id: 'ANTHROPIC_KEY', regex: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: 'GEMINI_KEY', regex: /AIza[0-9A-Za-z_-]{35}/g },
  { id: 'GITHUB_TOKEN', regex: /(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}/g },
  { id: 'AWS_KEY', regex: /(?:AKIA|ASIA)[0-9A-Z]{16}/g },
  { id: 'JWT_TOKEN', regex: /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { id: 'DB_CONN_URI', regex: /(?:postgres|mysql|mongodb|redis)s?:\/\/[^:\s]+:[^@\s]+@[^\s]+/gi },
  { id: 'AUTH_HEADER', regex: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi },
];

const SENSITIVE_CONTEXT_RE = /(?:secret|token|key|password|passwd|auth|credential|webhook)/i;
const GIT_SHA40_RE = /^[a-f0-9]{40}$/;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SRI_HASH_RE = /^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/;

function shannonEntropy(str: string): number {
  if (!str.length) return 0;
  const counts = new Map<string, number>();
  for (const ch of str) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const c of counts.values()) {
    const p = c / str.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function makeMarker(ruleId: string, raw: string): string {
  const hash8 = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return `[REDACTED:${ruleId}:${hash8}]`;
}

/**
 * FR-SEC-05 三层 Secret Redactor：
 * - Layer 1: 结构化前缀正则库
 * - Layer 2: 香农熵 + 敏感上下文关键字加权（排除 40 位 Git SHA、UUID v4、SRI 哈希、Data URI）
 * - Layer 3: Keychain 已知凭据及其 Base64 / URL-encoded 变体反向匹配
 */
export class SecretRedactor {
  private readonly getVaultSecrets: () => string[];

  constructor(getVaultSecrets: () => string[] = () => []) {
    this.getVaultSecrets = getVaultSecrets;
  }

  redactText(input: string): RedactionResult {
    let out = input;
    let count = 0;
    const rules = new Set<string>();

    // Layer 3 first (exact Keychain secret & encodings)
    for (const secret of this.getVaultSecrets()) {
      if (secret.length < 8) continue;
      const variants = [
        secret,
        Buffer.from(secret, 'utf8').toString('base64'),
        encodeURIComponent(secret),
      ];
      for (const variant of variants) {
        if (variant.length >= 8 && out.includes(variant)) {
          const marker = makeMarker('KEYCHAIN_VAULT', secret);
          const parts = out.split(variant);
          count += parts.length - 1;
          out = parts.join(marker);
          rules.add('KEYCHAIN_VAULT');
        }
      }
    }

    // Layer 1 structured patterns
    for (const { id, regex } of LAYER1_PATTERNS) {
      regex.lastIndex = 0;
      out = out.replace(regex, (match) => {
        count += 1;
        rules.add(id);
        return makeMarker(id, match);
      });
    }

    // Layer 2 Shannon entropy line-by-line
    const lines = out.split('\n');
    const redactedLines = lines.map((line) => {
      if (line.includes('data:image/')) return line;
      const hasContext = SENSITIVE_CONTEXT_RE.test(line);
      return line.replace(/[A-Za-z0-9_+/=-]{20,}/g, (token) => {
        if (token.startsWith('REDACTED:')) return token;
        if (GIT_SHA40_RE.test(token) && !hasContext) return token;
        if (UUID_V4_RE.test(token) || SRI_HASH_RE.test(token)) return token;
        const entropy = shannonEntropy(token);
        const isHex = /^[a-fA-F0-9]+$/.test(token);
        const hit =
          (isHex && hasContext && entropy >= 3.2) ||
          (!isHex && hasContext && entropy >= 4.5) ||
          (!isHex && token.length >= 32 && entropy >= 4.9);
        if (hit) {
          count += 1;
          rules.add('HIGH_ENTROPY');
          return makeMarker('HIGH_ENTROPY', token);
        }
        return token;
      });
    });

    return {
      redacted: redactedLines.join('\n'),
      count,
      rules: Array.from(rules),
    };
  }

  redactObject(value: unknown): unknown {
    if (typeof value === 'string') return this.redactText(value).redacted;
    if (Array.isArray(value)) return value.map((item) => this.redactObject(item));
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = this.redactObject(v);
      }
      return out;
    }
    return value;
  }
}
