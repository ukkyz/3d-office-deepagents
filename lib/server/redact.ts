// Shared redaction for anything that leaves the server: traces, context previews.
const SENSITIVE_HEADER = /^(authorization|proxy-authorization|x-api-key|api-key|cookie|set-cookie)$/i;
const SENSITIVE_PARAM = /^(key|api_key|apikey|token|access_token)$/i;

export function redactHeaders(headers: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name, SENSITIVE_HEADER.test(name) ? "[redacted]" : value]),
  );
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
    return url;
  }
}

/** Auth headers a provider SDK puts on the wire, with the secret replaced. */
export function providerAuthHeaders(provider: string, hasKey: boolean): Record<string, string> {
  if (!hasKey) return {};
  if (provider === "anthropic") return { "x-api-key": "[redacted]", "anthropic-version": "2023-06-01" };
  if (provider === "google") return { "x-goog-api-key": "[redacted]" };
  return { authorization: "Bearer [redacted]" };
}

/** Keep a JSON payload under a sane size without losing its shape. */
export function capJson(value: unknown, max = 64_000): unknown {
  const text = JSON.stringify(value);
  if (text.length <= max) return value;
  return { truncated: true, bytes: text.length, preview: text.slice(0, max) };
}

/** Replace any known secret values in a string with [redacted]. */
export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join("[redacted]");
    }
  }
  return out;
}