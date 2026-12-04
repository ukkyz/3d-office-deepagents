// Shared redaction and secret-detection helpers for traces, config exports,
// errors, SSE envelopes, and persisted artifacts.

const SENSITIVE_HEADER_EXACT =
  /^(authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|x-auth-token|ocp-apim-subscription-key|cookie|set-cookie)$/i;

const SENSITIVE_HEADER_KEYWORD = /(secret|password|passwd|token|api[-_]?key|credential|private[-_]?key|session)/i;

const SENSITIVE_PARAM = /^(key|api_key|apikey|token|access_token|secret|password|sig|signature|x-amz-security-token|x-amz-credential)$/i;

// Common raw credential shapes that must never be stored in literal config headers or leaked in text.
const SECRET_VALUE_PATTERNS: RegExp[] = [
  /^\s*(Bearer|Basic|Digest|Token|ApiKey|AWS4-HMAC-SHA256)\s+\S+/i,
  /\bsk-[A-Za-z0-9_-]{12,}\b/,
  /\brk-[A-Za-z0-9_-]{12,}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bASIA[0-9A-Z]{16}\b/,
  /\bscrypt\$[0-9a-f]+\$[0-9a-f]+/i,
];

const ENV_PLACEHOLDER_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$|^\$([A-Za-z_][A-Za-z0-9_]*)$/;

export function isSensitiveHeaderName(name: string): boolean {
  const trimmed = name.trim();
  return SENSITIVE_HEADER_EXACT.test(trimmed) || SENSITIVE_HEADER_KEYWORD.test(trimmed);
}

export function looksLikeSecretValue(value: string): boolean {
  if (!value || typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed === "[redacted]") return false;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.test(trimmed)) return true;
  }
  return false;
}

export type HeaderAuditIssue = {
  header: string;
  reason: string;
};

/**
 * Validates literal headers supplied in a binding. Secret-bearing header names
 * or secret-shaped literal values are rejected; callers should use `apiKeyEnv`
 * or `headerSecrets` (mapping header name -> server env var name) instead.
 */
export function auditLiteralHeaders(headers: Record<string, string> | undefined): HeaderAuditIssue[] {
  if (!headers) return [];
  const issues: HeaderAuditIssue[] = [];
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.trim();
    if (!name || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) {
      issues.push({ header: rawName || "(empty)", reason: "invalid HTTP header name" });
      continue;
    }
    if (/[\r\n]/.test(rawValue)) {
      issues.push({ header: name, reason: "header value must not contain CR/LF characters" });
      continue;
    }
    if (ENV_PLACEHOLDER_RE.test(rawValue.trim())) {
      issues.push({
        header: name,
        reason: `header "${name}" uses an inline env placeholder — move the env var name to headerSecrets["${name}"]`,
      });
      continue;
    }
    if (isSensitiveHeaderName(name)) {
      issues.push({
        header: name,
        reason: `literal secret header "${name}" is not allowed — reference an env var in headerSecrets["${name}"] or apiKeyEnv`,
      });
      continue;
    }
    if (looksLikeSecretValue(rawValue)) {
      issues.push({
        header: name,
        reason: `header "${name}" appears to contain a literal credential — reference an env var in headerSecrets["${name}"]`,
      });
    }
  }
  return issues;
}

export type MigratedHeaders = {
  headers?: Record<string, string>;
  headerSecrets?: Record<string, string>;
  warnings: string[];
  changed: boolean;
};

/**
 * Safely migrates or scrubs legacy literal headers read from pre-Phase-8
 * SQLite rows or imported JSON files:
 *   1. `${ENV_VAR}` / `$ENV_VAR` values become `headerSecrets[name] = "ENV_VAR"`.
 *   2. Literal secret headers matching an existing server env var value are
 *      converted to `headerSecrets[name] = matchingEnvKey`.
 *   3. Remaining literal secret headers are stripped (never returned to callers)
 *      with a non-secret operator warning explaining how to set `headerSecrets`.
 */
export function migrateLegacyBindingHeaders(
  headers: Record<string, string> | null | undefined,
  existingHeaderSecrets: Record<string, string> | null | undefined,
  scopeLabel: string,
  env: Record<string, string | undefined> = process.env,
): MigratedHeaders {
  const safeHeaders: Record<string, string> = {};
  const headerSecrets: Record<string, string> = { ...(existingHeaderSecrets ?? {}) };
  const warnings: string[] = [];
  let changed = false;

  if (!headers) {
    return {
      headers: undefined,
      headerSecrets: Object.keys(headerSecrets).length ? headerSecrets : undefined,
      warnings,
      changed: false,
    };
  }

  // Reverse lookup of non-trivial env values (>= 8 chars) so matching legacy values can map cleanly.
  const valueToEnvName = new Map<string, string>();
  for (const [envKey, envVal] of Object.entries(env)) {
    if (!envVal || envVal.trim().length < 8) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKey) && !valueToEnvName.has(envVal.trim())) {
      valueToEnvName.set(envVal.trim(), envKey);
    }
  }

  for (const [name, rawVal] of Object.entries(headers)) {
    const val = String(rawVal ?? "");
    const placeholder = ENV_PLACEHOLDER_RE.exec(val.trim());
    if (placeholder) {
      const envName = placeholder[1] || placeholder[2];
      headerSecrets[name] = envName;
      warnings.push(`${scopeLabel}: migrated header "${name}" placeholder to headerSecrets["${name}"] = "${envName}"`);
      changed = true;
      continue;
    }

    const sensitive = isSensitiveHeaderName(name) || looksLikeSecretValue(val);
    if (!sensitive) {
      safeHeaders[name] = val;
      continue;
    }

    const strippedBearer = val.trim().replace(/^Bearer\s+/i, "").trim();
    const matchedEnv = valueToEnvName.get(val.trim()) ?? (strippedBearer === val.trim() ? valueToEnvName.get(strippedBearer) : undefined);
    if (matchedEnv) {
      headerSecrets[name] = matchedEnv;
      warnings.push(`${scopeLabel}: migrated secret header "${name}" to headerSecrets["${name}"] = "${matchedEnv}"`);
      changed = true;
      continue;
    }

    warnings.push(
      `${scopeLabel}: dropped legacy secret-bearing literal header "${name}" — move its credential into an environment variable and set headerSecrets["${name}"]`,
    );
    changed = true;
  }

  return {
    headers: Object.keys(safeHeaders).length ? safeHeaders : undefined,
    headerSecrets: Object.keys(headerSecrets).length ? headerSecrets : undefined,
    warnings,
    changed,
  };
}

export function redactHeaders(
  headers: Record<string, string>,
  headerSecrets?: Record<string, string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = isSensitiveHeaderName(name) || looksLikeSecretValue(value) ? "[redacted]" : value;
  }
  if (headerSecrets) {
    for (const name of Object.keys(headerSecrets)) {
      out[name] = "[redacted]";
    }
  }
  return out;
}

export function safeUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    parsed.username = "";
    parsed.password = "";
    for (const name of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_PARAM.test(name)) parsed.searchParams.set(name, "[redacted]");
    }
    return parsed.toString();
  } catch {
    return redactInlinePatterns(url);
  }
}

/** Auth headers a provider SDK puts on the wire, with the secret replaced. */
export function providerAuthHeaders(provider: string, hasKey: boolean): Record<string, string> {
  if (!hasKey) return {};
  if (provider === "anthropic") return { "x-api-key": "[redacted]", "anthropic-version": "2023-06-01" };
  if (provider === "google") return { "x-goog-api-key": "[redacted]" };
  if (provider === "azure-openai") return { "api-key": "[redacted]" };
  if (provider === "aws-bedrock") return { authorization: "[redacted]" };
  return { authorization: "Bearer [redacted]" };
}

/** Keep a JSON payload under a sane size without losing its shape. */
export function capJson(value: unknown, max = 64_000): unknown {
  const text = JSON.stringify(value);
  if (!text) return value;
  if (text.length <= max) return value;
  return { truncated: true, bytes: text.length, preview: text.slice(0, max) };
}

export function redactInlinePatterns(text: string): string {
  let out = text;
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[redacted]");
  out = out.replace(/\brk-[A-Za-z0-9_-]{12,}\b/g, "[redacted]");
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[redacted]");
  out = out.replace(/\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, "[redacted]");
  out = out.replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, "[redacted]");
  out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g, "[redacted]");
  out = out.replace(/\b(AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted]");
  out = out.replace(/\bscrypt\$[0-9a-f]+\$[0-9a-f]+/gi, "[redacted]");
  out = out.replace(/([?&](?:key|api_key|apikey|token|access_token|secret|password)=)[^&\s"']+/gi, "$1[redacted]");
  return out;
}

/** Replace any known secret values and common credential patterns in a string with [redacted]. */
export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return redactInlinePatterns(out);
}

/** Recursively redacts strings and sensitive keys in a JSON-compatible value. */
export function redactDeep(value: unknown, secrets: string[], depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (typeof value === "string") return redactSecrets(value, secrets);
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => redactDeep(item, secrets, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveHeaderName(k) || SENSITIVE_PARAM.test(k) || /^(apiKey|secretAccessKey|sessionToken|bedrockApiSecret|bedrockBearerToken|systemPrompt)$/i.test(k)) {
        out[k] = "[redacted]";
      } else {
        out[k] = redactDeep(v, secrets, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}
