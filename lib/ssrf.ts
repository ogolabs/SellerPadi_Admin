import dns from "node:dns/promises";
import net from "node:net";

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && parts[2] === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && parts[2] === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && parts[2] === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) {
    return isPrivateOrReservedIpv4(ip);
  }
  if (family === 6) {
    const normalized = ip.trim().toLowerCase();
    if (normalized === "::" || normalized === "::1") return true;
    // IPv4-mapped IPv6 address (e.g. ::ffff:127.0.0.1)
    if (normalized.startsWith("::ffff:")) {
      const mapped = normalized.slice(7);
      if (net.isIP(mapped) === 4) {
        return isPrivateOrReservedIpv4(mapped);
      }
    }
    const firstHextet = normalized.split(":")[0];
    if (firstHextet) {
      const val = parseInt(firstHextet, 16);
      if (!Number.isNaN(val)) {
        if ((val & 0xfe00) === 0xfc00) return true; // fc00::/7 (unique local)
        if ((val & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
        if ((val & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
      }
    }
    return false;
  }
  return true;
}

function isBlockedHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!lower) return true;
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower === "metadata.google.internal" ||
    lower === "metadata"
  ) {
    return true;
  }
  return false;
}

export type SafeWebhookUrlResult =
  | { ok: true; url: string }
  | { ok: false; error: string };

/**
 * Validates that an outbound webhook URL uses HTTPS, has no embedded credentials,
 * is not targeting a blocked internal hostname, and resolves exclusively to public IPs.
 */
export async function validateSafeWebhookUrl(rawUrl: string): Promise<SafeWebhookUrlResult> {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) {
    return { ok: false, error: "Webhook URL is required." };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Webhook URL is not a valid URL." };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, error: "Webhook URL must use https://." };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: "Webhook URL must not contain embedded credentials." };
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isBlockedHostname(hostname)) {
    return { ok: false, error: "Webhook URL hostname is not permitted." };
  }

  // If literal IP, check directly
  if (net.isIP(hostname) !== 0) {
    if (isPrivateOrReservedIp(hostname)) {
      return { ok: false, error: "Webhook URL must resolve to a public IP address." };
    }
    return { ok: true, url: parsed.toString() };
  }

  // Resolve DNS and verify every returned record is public
  try {
    const records = await dns.lookup(hostname, { all: true, verbatim: true });
    if (!records || records.length === 0) {
      return { ok: false, error: "Webhook hostname could not be resolved." };
    }
    for (const record of records) {
      if (isPrivateOrReservedIp(record.address)) {
        return { ok: false, error: "Webhook URL resolves to a private or reserved IP address." };
      }
    }
  } catch {
    return { ok: false, error: "Webhook hostname could not be resolved." };
  }

  return { ok: true, url: parsed.toString() };
}
