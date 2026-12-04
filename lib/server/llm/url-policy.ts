import dns from "node:dns";
import net from "node:net";

import { safeUrl } from "../redact";

export type IpCategory =
  | "public"
  | "loopback"
  | "private"
  | "metadata"
  | "link-local"
  | "reserved"
  | "invalid";

export type IpClassification = {
  category: IpCategory;
  normalized: string;
  reason?: string;
};

export type EndpointPolicy = {
  allowLocal: boolean;
  allowPrivate: boolean;
  /** Normalized allowlisted hostnames or `host:port` / `origin` entries. Never bypasses metadata block. */
  allowedHosts: Set<string>;
  timeoutMs: number;
  maxResponseBytes: number;
  maxRedirects: number;
};

export type DnsLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

export class EndpointPolicyError extends Error {
  readonly code:
    | "INVALID_URL"
    | "SCHEME_BLOCKED"
    | "CREDENTIALS_IN_URL"
    | "TLS_REQUIRED"
    | "METADATA_BLOCKED"
    | "LOCAL_ENDPOINT_BLOCKED"
    | "PRIVATE_ENDPOINT_BLOCKED"
    | "RESERVED_ADDRESS_BLOCKED"
    | "DNS_RESOLUTION_FAILED"
    | "REDIRECT_BLOCKED"
    | "REDIRECT_LIMIT"
    | "RESPONSE_TOO_LARGE"
    | "ENDPOINT_TIMEOUT";

  constructor(code: EndpointPolicyError["code"], message: string) {
    super(message);
    this.name = "EndpointPolicyError";
    this.code = code;
  }
}

const METADATA_HOSTNAMES = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

function truthyEnv(val: string | undefined): boolean {
  if (!val) return false;
  const v = val.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function parseEndpointPolicy(env: Record<string, string | undefined> = process.env): EndpointPolicy {
  const allowedHosts = new Set<string>();
  const rawAllowed = env.DEEPAGENTS_ALLOWED_ENDPOINT_HOSTS ?? "";
  for (const part of rawAllowed.split(",")) {
    const item = part.trim().toLowerCase();
    if (!item) continue;
    try {
      if (item.includes("://")) {
        const u = new URL(item);
        allowedHosts.add(u.origin.toLowerCase());
        allowedHosts.add(u.host.toLowerCase());
        allowedHosts.add(u.hostname.toLowerCase());
      } else {
        allowedHosts.add(item);
      }
    } catch {
      allowedHosts.add(item);
    }
  }

  return {
    allowLocal: truthyEnv(env.DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS),
    allowPrivate: truthyEnv(env.DEEPAGENTS_ALLOW_PRIVATE_ENDPOINTS),
    allowedHosts,
    timeoutMs: clampInt(env.DEEPAGENTS_ENDPOINT_TIMEOUT_MS, 120_000, 1_000, 600_000),
    maxResponseBytes: clampInt(env.DEEPAGENTS_MAX_RESPONSE_BYTES, 10 * 1024 * 1024, 4_096, 100 * 1024 * 1024),
    maxRedirects: clampInt(env.DEEPAGENTS_MAX_ENDPOINT_REDIRECTS, 3, 0, 5),
  };
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

function classifyIpv4Octets([a, b, c, d]: [number, number, number, number]): IpClassification {
  const normalized = `${a}.${b}.${c}.${d}`;

  // Cloud metadata & link-local (169.254.0.0/16 and Alibaba 100.100.100.200) — ALWAYS BLOCKED.
  if (a === 169 && b === 254) {
    return {
      category: a === 169 && b === 254 && c === 169 && d === 254 ? "metadata" : "link-local",
      normalized,
      reason: "link-local / cloud metadata range 169.254.0.0/16 is permanently blocked",
    };
  }
  if (a === 100 && b === 100 && c === 100 && d === 200) {
    return {
      category: "metadata",
      normalized,
      reason: "cloud metadata address 100.100.100.200 is permanently blocked",
    };
  }

  // Loopback 127.0.0.0/8
  if (a === 127) {
    return {
      category: "loopback",
      normalized,
      reason: "loopback range 127.0.0.0/8 requires DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS=true",
    };
  }

  // RFC 1918 private networks
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return {
      category: "private",
      normalized,
      reason: "RFC 1918 private network requires DEEPAGENTS_ALLOW_PRIVATE_ENDPOINTS=true",
    };
  }

  // Unspecified, CGNAT, IETF protocol, TEST-NETs, benchmark, multicast, broadcast/reserved
  if (
    a === 0 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113) ||
    a >= 224
  ) {
    return {
      category: "reserved",
      normalized,
      reason: `non-routable / reserved IPv4 address ${normalized} is blocked`,
    };
  }

  return { category: "public", normalized };
}

/** Expands an IPv6 literal into 8 16-bit groups, returning null if malformed. */
function expandIpv6Groups(rawIp: string): number[] | null {
  let ip = rawIp.trim();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  // Zone index (e.g. fe80::1%eth0) implies link-local interface scope.
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);

  // Embedded dotted-quad in last 32 bits (e.g. ::ffff:127.0.0.1)
  if (ip.includes(".")) {
    const lastColon = ip.lastIndexOf(":");
    if (lastColon === -1) return null;
    const v4 = parseIpv4Octets(ip.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return null;
      out.push(Number.parseInt(token, 16));
    }
    return out;
  };

  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0]);
    const right = parseSide(doubleColonParts[1]);
    if (!left || !right || left.length + right.length >= 8) return null;
    const zeros = new Array<number>(8 - left.length - right.length).fill(0);
    return [...left, ...zeros, ...right];
  }

  const full = parseSide(ip);
  if (!full || full.length !== 8) return null;
  return full;
}

export function classifyIpAddress(rawIp: string): IpClassification {
  let cleaned = rawIp.trim();
  if (cleaned.startsWith("[") && cleaned.endsWith("]")) cleaned = cleaned.slice(1, -1);

  if (cleaned.includes("%")) {
    return {
      category: "link-local",
      normalized: cleaned,
      reason: "IPv6 zone-scoped link-local address is permanently blocked",
    };
  }

  const v4 = parseIpv4Octets(cleaned);
  if (v4) return classifyIpv4Octets(v4);

  if (net.isIP(cleaned) !== 6) {
    return { category: "invalid", normalized: cleaned, reason: "invalid IP literal" };
  }

  const groups = expandIpv6Groups(cleaned);
  if (!groups) {
    return { category: "invalid", normalized: cleaned, reason: "malformed IPv6 literal" };
  }
  const normalized = groups.map((g) => g.toString(16).padStart(4, "0")).join(":");

  // :: unspecified
  if (groups.every((g) => g === 0)) {
    return { category: "reserved", normalized, reason: "unspecified IPv6 :: is blocked" };
  }

  // ::1 loopback
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) {
    return {
      category: "loopback",
      normalized: "::1",
      reason: "IPv6 loopback ::1 requires DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS=true",
    };
  }

  // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96 with non-zero low 32 bits)
  const isV4Mapped =
    groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0);
  if (isV4Mapped) {
    const hi = groups[6];
    const lo = groups[7];
    return classifyIpv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }

  // NAT64 well-known prefix 64:ff9b::/96 -> inspect embedded IPv4
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    const hi = groups[6];
    const lo = groups[7];
    return classifyIpv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }

  // 6to4 2002::/16 -> inspect embedded IPv4 in groups[1..2]
  if (groups[0] === 0x2002) {
    const hi = groups[1];
    const lo = groups[2];
    const embedded = classifyIpv4Octets([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
    if (embedded.category !== "public") return embedded;
  }

  // AWS EC2 IPv6 IMDS fd00:ec2::254 — ALWAYS BLOCKED even if private endpoints are allowed
  if (
    groups[0] === 0xfd00 &&
    groups[1] === 0x0ec2 &&
    groups.slice(2, 7).every((g) => g === 0) &&
    groups[7] === 0x0254
  ) {
    return {
      category: "metadata",
      normalized,
      reason: "AWS IPv6 metadata address fd00:ec2::254 is permanently blocked",
    };
  }

  // Link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfe80) {
    return {
      category: "link-local",
      normalized,
      reason: "IPv6 link-local range fe80::/10 is permanently blocked",
    };
  }

  // Unique local fc00::/7
  if ((groups[0] & 0xfe00) === 0xfc00) {
    return {
      category: "private",
      normalized,
      reason: "IPv6 unique-local range fc00::/7 requires DEEPAGENTS_ALLOW_PRIVATE_ENDPOINTS=true",
    };
  }

  // Multicast ff00::/8 or documentation 2001:db8::/32
  if ((groups[0] & 0xff00) === 0xff00 || (groups[0] === 0x2001 && groups[1] === 0x0db8)) {
    return {
      category: "reserved",
      normalized,
      reason: `non-routable IPv6 address ${normalized} is blocked`,
    };
  }

  return { category: "public", normalized };
}

function isHostAllowlisted(parsed: URL, policy: EndpointPolicy): boolean {
  if (policy.allowedHosts.size === 0) return false;
  return (
    policy.allowedHosts.has(parsed.origin.toLowerCase()) ||
    policy.allowedHosts.has(parsed.host.toLowerCase()) ||
    policy.allowedHosts.has(parsed.hostname.toLowerCase())
  );
}

function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower.endsWith(".localhost");
}

function isPrivateHostnameSuffix(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower.endsWith(".internal") || lower.endsWith(".local") || lower.endsWith(".home.arpa");
}

function assertIpPermitted(
  classification: IpClassification,
  allowlisted: boolean,
  policy: EndpointPolicy,
  displayUrl: string,
): void {
  if (classification.category === "metadata" || classification.category === "link-local") {
    throw new EndpointPolicyError(
      "METADATA_BLOCKED",
      `Outbound URL blocked (${displayUrl}): ${classification.reason}`,
    );
  }
  if (classification.category === "reserved" || classification.category === "invalid") {
    throw new EndpointPolicyError(
      "RESERVED_ADDRESS_BLOCKED",
      `Outbound URL blocked (${displayUrl}): ${classification.reason}`,
    );
  }
  if (classification.category === "loopback" && !policy.allowLocal && !allowlisted) {
    throw new EndpointPolicyError(
      "LOCAL_ENDPOINT_BLOCKED",
      `Outbound URL blocked (${displayUrl}): local loopback endpoints are disabled by policy (set DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS=true to permit local development servers)`,
    );
  }
  if (classification.category === "private" && !policy.allowPrivate && !allowlisted) {
    throw new EndpointPolicyError(
      "PRIVATE_ENDPOINT_BLOCKED",
      `Outbound URL blocked (${displayUrl}): private network endpoints are disabled by policy (set DEEPAGENTS_ALLOW_PRIVATE_ENDPOINTS=true or DEEPAGENTS_ALLOWED_ENDPOINT_HOSTS)`,
    );
  }
}

/**
 * Static URL validation (no DNS I/O). Validates scheme, embedded credentials,
 * sensitive query params, metadata hostnames, IP literals, local/private
 * hostnames, and remote HTTPS requirement.
 */
export function validateEndpointUrlStatic(
  rawUrl: string,
  policy: EndpointPolicy = parseEndpointPolicy(),
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new EndpointPolicyError("INVALID_URL", `Invalid endpoint URL: ${safeUrl(rawUrl) ?? "(malformed)"}`);
  }

  const display = safeUrl(parsed.toString()) ?? parsed.origin;

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new EndpointPolicyError(
      "SCHEME_BLOCKED",
      `Endpoint URL scheme "${parsed.protocol}" is not permitted (${display}); use https://`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new EndpointPolicyError(
      "CREDENTIALS_IN_URL",
      `Endpoint URL must not embed username/password credentials (${display}); use apiKeyEnv or headerSecrets`,
    );
  }

  for (const key of parsed.searchParams.keys()) {
    if (/^(key|api_key|apikey|token|access_token|secret|password)$/i.test(key)) {
      throw new EndpointPolicyError(
        "CREDENTIALS_IN_URL",
        `Endpoint URL must not embed secret query parameter "${key}" (${display}); use apiKeyEnv or headerSecrets`,
      );
    }
  }

  const hostLower = parsed.hostname.toLowerCase();
  if (!hostLower) {
    throw new EndpointPolicyError("INVALID_URL", `Endpoint URL is missing hostname (${display})`);
  }

  if (METADATA_HOSTNAMES.has(hostLower) || hostLower.endsWith(".metadata.google.internal")) {
    throw new EndpointPolicyError(
      "METADATA_BLOCKED",
      `Outbound URL blocked (${display}): cloud metadata hostname "${hostLower}" is permanently blocked`,
    );
  }

  const allowlisted = isHostAllowlisted(parsed, policy);
  const cleanHost = hostLower.startsWith("[") && hostLower.endsWith("]") ? hostLower.slice(1, -1) : hostLower;
  const ipVersion = net.isIP(cleanHost);

  let isLocalTarget = false;
  if (ipVersion !== 0) {
    const ipClass = classifyIpAddress(cleanHost);
    assertIpPermitted(ipClass, allowlisted, policy, display);
    isLocalTarget = ipClass.category === "loopback";
  } else if (isLocalHostname(hostLower)) {
    if (!policy.allowLocal && !allowlisted) {
      throw new EndpointPolicyError(
        "LOCAL_ENDPOINT_BLOCKED",
        `Outbound URL blocked (${display}): localhost endpoints are disabled by policy (set DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS=true to permit local development servers)`,
      );
    }
    isLocalTarget = true;
  } else if (isPrivateHostnameSuffix(hostLower)) {
    if (!policy.allowPrivate && !allowlisted) {
      throw new EndpointPolicyError(
        "PRIVATE_ENDPOINT_BLOCKED",
        `Outbound URL blocked (${display}): internal hostname "${hostLower}" requires DEEPAGENTS_ALLOW_PRIVATE_ENDPOINTS=true or DEEPAGENTS_ALLOWED_ENDPOINT_HOSTS`,
      );
    }
  }

  // Remote endpoints MUST use TLS (https://), unless explicitly allowlisted with http:// origin.
  const explicitHttpOriginAllowlisted = policy.allowedHosts.has(parsed.origin.toLowerCase());
  if (parsed.protocol === "http:" && !isLocalTarget && !explicitHttpOriginAllowlisted) {
    throw new EndpointPolicyError(
      "TLS_REQUIRED",
      `Remote endpoint must use HTTPS (${display}); plain HTTP is only allowed for local loopback when DEEPAGENTS_ALLOW_LOCAL_ENDPOINTS=true`,
    );
  }

  return parsed;
}

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return records;
};

/**
 * Full URL + DNS resolution check. Ensures every resolved A/AAAA record for the
 * hostname satisfies the active EndpointPolicy before any socket is opened.
 */
export async function validateEndpointUrlAndDns(
  rawUrl: string,
  policy: EndpointPolicy = parseEndpointPolicy(),
  dnsLookup: DnsLookupFn = defaultDnsLookup,
): Promise<URL> {
  const parsed = validateEndpointUrlStatic(rawUrl, policy);
  const display = safeUrl(parsed.toString()) ?? parsed.origin;
  const allowlisted = isHostAllowlisted(parsed, policy);
  const cleanHost =
    parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;

  if (net.isIP(cleanHost) !== 0) {
    return parsed;
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await dnsLookup(cleanHost);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new EndpointPolicyError(
      "DNS_RESOLUTION_FAILED",
      `DNS lookup failed for endpoint host "${cleanHost}" (${display}): ${msg}`,
    );
  }

  if (!records || records.length === 0) {
    throw new EndpointPolicyError(
      "DNS_RESOLUTION_FAILED",
      `DNS lookup returned no addresses for endpoint host "${cleanHost}" (${display})`,
    );
  }

  for (const record of records) {
    const ipClass = classifyIpAddress(record.address);
    assertIpPermitted(ipClass, allowlisted, policy, `${display} -> ${record.address}`);
  }

  return parsed;
}

function wrapBodyWithByteLimit(response: Response, maxBytes: number, displayUrl: string): Response {
  const contentLength = response.headers.get("content-length");
  if (contentLength) {
    const declared = Number.parseInt(contentLength, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        void response.body?.cancel();
      } catch {
        // ignore cancel failure
      }
      throw new EndpointPolicyError(
        "RESPONSE_TOO_LARGE",
        `Endpoint response from ${displayUrl} declared ${declared} bytes, exceeding limit of ${maxBytes} bytes`,
      );
    }
  }

  if (!response.body) return response;

  let seen = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > maxBytes) {
        controller.error(
          new EndpointPolicyError(
            "RESPONSE_TOO_LARGE",
            `Endpoint response from ${displayUrl} exceeded maximum size of ${maxBytes} bytes`,
          ),
        );
        return;
      }
      controller.enqueue(chunk);
    },
  });

  const wrappedStream = response.body.pipeThrough(limiter);
  return new Response(wrappedStream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function stripCrossOriginAuthHeaders(headers: Headers): Headers {
  const next = new Headers(headers);
  for (const key of [...next.keys()]) {
    if (
      /^(authorization|proxy-authorization|api-key|x-api-key|x-goog-api-key|x-auth-token|ocp-apim-subscription-key|cookie)$/i.test(
        key,
      )
    ) {
      next.delete(key);
    }
  }
  return next;
}

export type PolicyFetchOptions = {
  policy?: EndpointPolicy;
  dnsLookup?: DnsLookupFn;
  baseFetch?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
};

/**
 * Creates a fetch implementation that enforces:
 *   - static URL + scheme + TLS validation
 *   - pre-flight DNS lookup & IP classification (blocking SSRF / DNS rebinding to metadata, loopback, RFC1918)
 *   - manual redirect following with full re-validation, no HTTPS->HTTP downgrade, and cross-origin auth header stripping
 *   - hard per-request timeout
 *   - response byte ceiling (Content-Length + streaming TransformStream guard)
 */
export function createPolicyFetch(opts: PolicyFetchOptions = {}): typeof fetch {
  const policy = opts.policy ?? parseEndpointPolicy();
  const dnsLookup = opts.dnsLookup ?? defaultDnsLookup;
  const baseFetch = opts.baseFetch ?? globalThis.fetch;
  const timeoutMs = opts.timeoutMs ?? policy.timeoutMs;
  const maxResponseBytes = opts.maxResponseBytes ?? policy.maxResponseBytes;

  return async function policyFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const initialUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const baseMethod = init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET");
    let currentHeaders = new Headers(
      init?.headers ?? (typeof input === "object" && "headers" in input ? input.headers : undefined),
    );
    let currentBody = init?.body;
    let currentMethod = baseMethod;
    let currentUrl = initialUrl;

    const timeoutCtrl = new AbortController();
    const timer = setTimeout(() => {
      timeoutCtrl.abort(
        new EndpointPolicyError(
          "ENDPOINT_TIMEOUT",
          `Endpoint request timed out after ${timeoutMs}ms (${safeUrl(currentUrl) ?? "endpoint"})`,
        ),
      );
    }, timeoutMs);

    const callerSignal = init?.signal ?? (typeof input === "object" && "signal" in input ? input.signal : undefined);
    const onCallerAbort = () => timeoutCtrl.abort(callerSignal?.reason);
    if (callerSignal) {
      if (callerSignal.aborted) {
        clearTimeout(timer);
        throw callerSignal.reason ?? new Error("Request aborted");
      }
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }

    try {
      for (let hop = 0; hop <= policy.maxRedirects; hop++) {
        const validated = await validateEndpointUrlAndDns(currentUrl, policy, dnsLookup);
        const display = safeUrl(validated.toString()) ?? validated.origin;

        let res: Response;
        try {
          res = await baseFetch(validated.toString(), {
            ...init,
            method: currentMethod,
            headers: currentHeaders,
            body: currentBody,
            redirect: "manual",
            signal: timeoutCtrl.signal,
          });
        } catch (err) {
          if (timeoutCtrl.signal.aborted && timeoutCtrl.signal.reason instanceof EndpointPolicyError) {
            throw timeoutCtrl.signal.reason;
          }
          throw err;
        }

        if (res.status >= 300 && res.status < 400 && [301, 302, 303, 307, 308].includes(res.status)) {
          try {
            void res.body?.cancel();
          } catch {
            // ignore
          }
          if (hop >= policy.maxRedirects) {
            throw new EndpointPolicyError(
              "REDIRECT_LIMIT",
              `Endpoint exceeded maximum redirect limit (${policy.maxRedirects}) at ${display}`,
            );
          }
          const location = res.headers.get("location");
          if (!location) {
            throw new EndpointPolicyError(
              "REDIRECT_BLOCKED",
              `Endpoint returned ${res.status} redirect without a Location header (${display})`,
            );
          }

          let nextUrl: URL;
          try {
            nextUrl = new URL(location, validated);
          } catch {
            throw new EndpointPolicyError(
              "REDIRECT_BLOCKED",
              `Endpoint returned invalid redirect target (${display})`,
            );
          }

          if (validated.protocol === "https:" && nextUrl.protocol === "http:") {
            throw new EndpointPolicyError(
              "REDIRECT_BLOCKED",
              `Endpoint redirect downgraded HTTPS to HTTP (${display} -> ${safeUrl(nextUrl.toString())})`,
            );
          }

          if (nextUrl.origin !== validated.origin) {
            currentHeaders = stripCrossOriginAuthHeaders(currentHeaders);
          }
          if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === "POST")) {
            currentMethod = "GET";
            currentBody = undefined;
          }

          currentUrl = nextUrl.toString();
          continue;
        }

        return wrapBodyWithByteLimit(res, maxResponseBytes, display);
      }

      throw new EndpointPolicyError("REDIRECT_LIMIT", "Endpoint exceeded maximum redirect limit");
    } finally {
      clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener("abort", onCallerAbort);
    }
  };
}
