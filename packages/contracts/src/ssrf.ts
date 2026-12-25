import { lookup } from 'node:dns/promises';
import net from 'node:net';

export interface OutboundUrlPolicyOptions {
  allowLocalhostHttp?: boolean;
  skipDnsLookup?: boolean;
}

export type OutboundUrlCheckResult =
  | { safe: true; normalizedUrl: string; hostname: string }
  | { safe: false; reason: string };

export function isBlockedIpAddress(ip: string): boolean {
  const clean = ip.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) {
    const parts = clean.split('.').map(Number);
    const a = parts[0] ?? 0;
    const b = parts[1] ?? 0;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
    if (a === 127) return true; // 127.0.0.0/8 (Loopback)
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 (Link-local & Cloud metadata)
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }

  if (version === 6) {
    if (clean === '::1' || clean === '::') return true;
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true; // Unique local fc00::/7
    if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
      return true; // Link-local fe80::/10
    }
    if (clean.startsWith('::ffff:')) {
      return isBlockedIpAddress(clean.slice(7));
    }
    return false;
  }

  return false;
}

const BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'metadata',
  'instance-data',
  'localhost.localdomain',
]);

export function assertSafeOutboundUrlSyntax(
  rawUrl: string,
  options: OutboundUrlPolicyOptions = {},
): OutboundUrlCheckResult {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { safe: false, reason: 'Webhook URL must be a valid URL' };
  }

  if (parsed.username || parsed.password) {
    return { safe: false, reason: 'Webhook URL must not contain embedded credentials' };
  }

  const host = parsed.hostname.toLowerCase();
  const isLocalhost = host === 'localhost' || host === '127.0.0.1';

  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith('.internal') || host.endsWith('.local')) {
    return { safe: false, reason: 'Webhook URL cannot target internal or metadata hostnames' };
  }

  if (parsed.protocol === 'https:') {
    if (net.isIP(host) && isBlockedIpAddress(host)) {
      if (!(options.allowLocalhostHttp && isLocalhost)) {
        return {
          safe: false,
          reason: 'Webhook URL cannot target loopback, private, or link-local IP addresses',
        };
      }
    }
  } else if (parsed.protocol === 'http:' && options.allowLocalhostHttp && isLocalhost) {
    // Explicitly permitted only in non-production sandbox testing
  } else {
    return { safe: false, reason: 'Webhook URL must use HTTPS' };
  }

  return { safe: true, normalizedUrl: parsed.toString(), hostname: host };
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  options: OutboundUrlPolicyOptions = {},
): Promise<OutboundUrlCheckResult> {
  const syntax = assertSafeOutboundUrlSyntax(rawUrl, options);
  if (!syntax.safe) return syntax;

  const isLocalhost = syntax.hostname === 'localhost' || syntax.hostname === '127.0.0.1';
  if (options.skipDnsLookup || (options.allowLocalhostHttp && isLocalhost)) {
    return syntax;
  }

  if (net.isIP(syntax.hostname)) {
    if (isBlockedIpAddress(syntax.hostname)) {
      return {
        safe: false,
        reason: 'Webhook IP address is within a blocked private or metadata range',
      };
    }
    return syntax;
  }

  try {
    const records = await lookup(syntax.hostname, { all: true });
    if (records.length === 0) {
      return { safe: false, reason: 'Webhook hostname did not resolve to any IP address' };
    }
    for (const rec of records) {
      if (isBlockedIpAddress(rec.address)) {
        return {
          safe: false,
          reason: 'Webhook hostname resolved to a blocked internal/private IP (SSRF protection)',
        };
      }
    }
  } catch {
    return { safe: false, reason: 'Webhook hostname DNS lookup failed' };
  }

  return syntax;
}
