// Deep redaction for server diagnostics and error messages (PRD FR-07, TechStack §11.2).
// Masks registered secret strings (plus JSON-escaped forms), token-shaped values, sensitive fields and property names.

const SENSITIVE_FIELD = /^(token|api_key|apikey|authorization|x-goog-api-key|secret|password|customer_secret|sessionToken|rtcToken|cookie|set-cookie)$/i;
const SENSITIVE_PAIR = /(["']?[A-Za-z_-]*(?:token|secret|password|authorization|api[_-]?key|certificate|credential|signature|cookie)["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi;
const COOKIE_HEADER = /((?:set-)?cookie["']?[ \t]*:[ \t]*)("[^"]*"|[^\r\n]*)/gi;

export interface Redactor {
  redactString(text: string): string;
  redactDeep(value: unknown): unknown;
}

export function createRedactor(initialSecrets: Iterable<string> = []): Redactor {
  const pool = new Set<string>();
  const add = (value: string) => {
    if (!value || !value.trim()) return;
    pool.add(value);
    const escaped = JSON.stringify(value).slice(1, -1);
    if (escaped !== value) pool.add(escaped);
  };
  for (const s of initialSecrets) add(s);

  const redactString = (text: string): string => {
    let out = text;
    for (const s of [...pool].sort((a, b) => b.length - a.length)) {
      out = out.split(s).join('[REDACTED]');
    }
    return out
      .replace(COOKIE_HEADER, '$1[REDACTED]')
      .replace(/"(token|api_key|apiKey|authorization|x-goog-api-key|sessionToken|rtcToken)"\s*:\s*"[^"]*"/gi, '"$1": "[REDACTED]"')
      .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]{8,}/g, '$1 [REDACTED]')
      .replace(/\b007[A-Za-z0-9+/=]{40,}/g, '[RTC_TOKEN_REDACTED]')
      .replace(/\bpst1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[SESSION_TOKEN_REDACTED]')
      .replace(/\b(AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z_-]{20,}|sk-[0-9A-Za-z_-]{20,})/g, '[KEY_REDACTED]')
      .replace(/([?&]key=)[^&\s"]+/g, '$1[REDACTED]')
      .replace(SENSITIVE_PAIR, '$1[REDACTED]');
  };

  const redactDeep = (value: unknown): unknown => {
    if (typeof value === 'string') return redactString(value);
    if (Array.isArray(value)) return value.map(redactDeep);
    if (value && typeof value === 'object') {
      let n = 0;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        const safeKey = redactString(k);
        const outKey = safeKey === k ? k : `[REDACTED_KEY_${++n}]`;
        out[outKey] = SENSITIVE_FIELD.test(k) ? '[REDACTED]' : redactDeep(v);
      }
      return out;
    }
    return value ?? null;
  };

  return { redactString, redactDeep };
}
