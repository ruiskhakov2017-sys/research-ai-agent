/**
 * Модуль очистки логов и событий от случайного попадания секретных ключей и токенов.
 */

const SENSITIVE_KEY_PATTERN =
  /^(api[_-]?key|apikey|token|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|password|passwd|authorization|auth|cookie|set-cookie)$/i;

const SECRET_STRING_PATTERNS: Array<{ regex: RegExp; replacement: string }> = [
  // OpenRouter keys
  { regex: /\bsk-or-v1-[A-Za-z0-9_-]{10,}\b/g, replacement: "sk-or-[REDACTED]" },
  // OpenAI / Anthropic / generic sk-* keys
  { regex: /\bsk-[A-Za-z0-9_-]{10,}\b/g, replacement: "sk-[REDACTED]" },
  // Tavily Search API keys
  { regex: /\btvly-[A-Za-z0-9_-]{8,}\b/g, replacement: "tvly-[REDACTED]" },
  // Google Gemini API keys
  { regex: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: "AIza[REDACTED]" },
  // HTTP Bearer tokens
  {
    regex: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
    replacement: "$1[REDACTED]",
  },
  // Query parameters or key=value pairs with secrets
  {
    regex:
      /((?:api[_-]?key|apikey|access[_-]?token|token|secret|password)\s*[:=]\s*)(["']?)[^\s"',&;]+(\2)/gi,
    replacement: "$1$2[REDACTED]$3",
  },
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let cleaned = text;
  for (const { regex, replacement } of SECRET_STRING_PATTERNS) {
    cleaned = cleaned.replace(regex, replacement);
  }
  return cleaned;
}

export function redactObject<T>(value: T): T {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    return redactSecrets(value) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item)) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactObject(val);
      }
    }
    return out as T;
  }
  return value;
}
