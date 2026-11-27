import { URL } from 'url';
import dns from 'dns';
import net from 'net';

export interface SSRFCheckResult {
  isSafe: boolean;
  reason?: string;
  normalizedUrl?: string;
  resolvedIps?: string[];
}

export interface SSRFGuardOptions {
  allowLocalhost?: boolean;
  blockedPorts?: number[];
  maxTimeoutMs?: number;
  maxContentLengthBytes?: number;
}

export class SSRFGuard {
  // Dangerous service ports that should never be reachable via web proxy
  private static readonly DEFAULT_BLOCKED_PORTS = new Set<number>([
    20, 21,    // FTP
    22,        // SSH
    23,        // Telnet
    25,        // SMTP
    53,        // DNS
    69,        // TFTP
    110,       // POP3
    111,       // Portmapper
    135, 137, 138, 139, 445, // NetBIOS / SMB
    143,       // IMAP
    2375, 2376,// Docker Daemon API
    3306,      // MySQL
    5432,      // PostgreSQL
    6379,      // Redis
    8500,      // Consul
    9200,      // Elasticsearch
    10250, 10255, // Kubernetes Kubelet
    11211,     // Memcached
    27017,     // MongoDB
  ]);

  // Cloud metadata hostnames & domains (AWS, GCP, Azure, Alibaba, OpenStack, Oracle)
  private static readonly CLOUD_METADATA_HOSTS = new Set<string>([
    '169.254.169.254',
    '169.254.169.253',
    'metadata.google.internal',
    'metadata.goog',
    'metadata.azure.com',
    'instance-data',
    '100.100.100.200', // Alibaba Cloud IMDS
    'api.metadata.oraclecloud.com',
  ]);

  /**
   * Parse alternative IP representations (hex, octal, dword integer, dotted mixed)
   * into canonical IPv4 dotted-decimal string (a.b.c.d) or canonical IPv6.
   */
  public static parseCanonicalIp(host: string): string | null {
    if (!host) return null;

    // Strip enclosing brackets for IPv6: [::1] -> ::1
    let clean = host.trim().replace(/^\[|\]$/g, '');

    // 1. Direct standard IPv4 or IPv6
    if (net.isIPv4(clean) || net.isIPv6(clean)) {
      // Check IPv4-mapped IPv6 e.g. ::ffff:169.254.169.254 or ::ffff:a9fe:a9fe
      if (clean.toLowerCase().startsWith('::ffff:')) {
        const mapped = clean.substring(7);
        if (net.isIPv4(mapped)) return mapped;
        // Could be hex mapped e.g. ::ffff:a9fe:a9fe
        const hexParts = mapped.split(':');
        if (hexParts.length === 2) {
          const hi = parseInt(hexParts[0], 16);
          const lo = parseInt(hexParts[1], 16);
          if (!isNaN(hi) && !isNaN(lo)) {
            return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
          }
        }
      }
      return clean;
    }

    // 2. Dword integer representation (e.g. 2852039166 = 169.254.169.254, 2130706433 = 127.0.0.1)
    if (/^\d+$/.test(clean)) {
      const num = parseInt(clean, 10);
      if (!isNaN(num) && num >= 0 && num <= 0xffffffff) {
        return `${(num >>> 24) & 0xff}.${(num >>> 16) & 0xff}.${(num >>> 8) & 0xff}.${num & 0xff}`;
      }
    }

    // 3. Hexadecimal single dword (e.g. 0xa9fea9fe)
    if (/^0x[0-9a-fA-F]+$/i.test(clean)) {
      const num = parseInt(clean, 16);
      if (!isNaN(num) && num >= 0 && num <= 0xffffffff) {
        return `${(num >>> 24) & 0xff}.${(num >>> 16) & 0xff}.${(num >>> 8) & 0xff}.${num & 0xff}`;
      }
    }

    // 4. Mixed octal/hex/decimal parts (e.g. 0251.0372.0251.0372, 0xa9.0xfe.0xa9.0xfe, 127.1)
    const parts = clean.split('.');
    if (parts.length >= 2 && parts.length <= 4) {
      const octets: number[] = [];
      let valid = true;

      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        let val: number;

        if (/^0x[0-9a-fA-F]+$/i.test(part)) {
          val = parseInt(part, 16);
        } else if (/^0[0-7]+$/.test(part)) {
          val = parseInt(part, 8);
        } else if (/^\d+$/.test(part)) {
          val = parseInt(part, 10);
        } else {
          valid = false;
          break;
        }

        if (isNaN(val) || val < 0) {
          valid = false;
          break;
        }
        octets.push(val);
      }

      if (valid) {
        // Expand compact IPv4 notation (e.g. 127.1 -> 127.0.0.1; 10.1.2 -> 10.1.0.2)
        if (octets.length === 2 && octets[0] <= 255 && octets[1] <= 0xffffff) {
          return `${octets[0]}.${(octets[1] >>> 16) & 0xff}.${(octets[1] >>> 8) & 0xff}.${octets[1] & 0xff}`;
        }
        if (octets.length === 3 && octets[0] <= 255 && octets[1] <= 255 && octets[2] <= 0xffff) {
          return `${octets[0]}.${octets[1]}.${(octets[2] >>> 8) & 0xff}.${octets[2] & 0xff}`;
        }
        if (octets.length === 4 && octets.every((o) => o <= 255)) {
          return octets.join('.');
        }
      }
    }

    return null;
  }

  /**
   * Check if a canonical IP address belongs to blocked cloud metadata or link-local ranges.
   */
  public static isBlockedIp(ip: string, allowLocalhost: boolean = true): { blocked: boolean; reason?: string } {
    if (!ip) return { blocked: true, reason: 'Empty IP address' };

    // 1. Cloud Metadata IPv4: 169.254.169.254, 169.254.169.253, 100.100.100.200 (Alibaba)
    if (ip === '169.254.169.254' || ip === '169.254.169.253' || ip === '100.100.100.200') {
      return { blocked: true, reason: `Cloud metadata service IP blocked: ${ip}` };
    }

    // 2. Link-Local IPv4 range: 169.254.0.0/16 (RFC 3927)
    if (ip.startsWith('169.254.')) {
      return { blocked: true, reason: `IPv4 Link-Local address blocked: ${ip}` };
    }

    // 3. IPv6 Link-Local range: fe80::/10
    if (/^fe[89ab][0-9a-f]:/i.test(ip) || ip.toLowerCase().startsWith('fe80:')) {
      return { blocked: true, reason: `IPv6 Link-Local address blocked: ${ip}` };
    }

    // 4. Current network / 0.0.0.0
    if (ip === '0.0.0.0' || ip === '::') {
      return { blocked: true, reason: `Unspecified address blocked: ${ip}` };
    }

    // 5. Loopback: 127.0.0.0/8, ::1
    const isLoopback = ip.startsWith('127.') || ip === '::1';
    if (isLoopback && !allowLocalhost) {
      return { blocked: true, reason: `Localhost loopback address blocked in restricted environment: ${ip}` };
    }

    return { blocked: false };
  }

  /**
   * Deep validation of a target URL against SSRF attacks.
   * Performs protocol check, hostname validation, IP decoding, and async DNS resolution.
   */
  public static async validateUrl(
    rawUrl: string,
    options: SSRFGuardOptions = {}
  ): Promise<SSRFCheckResult> {
    const allowLocalhost = options.allowLocalhost ?? true;
    const blockedPorts = options.blockedPorts ? new Set(options.blockedPorts) : this.DEFAULT_BLOCKED_PORTS;

    if (!rawUrl || typeof rawUrl !== 'string') {
      return { isSafe: false, reason: 'URL must be a non-empty string.' };
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl.trim());
    } catch (err: any) {
      return { isSafe: false, reason: `Invalid URL format: ${err.message}` };
    }

    // 1. Protocol Validation: Only http and https permitted
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return {
        isSafe: false,
        reason: `SSRF Violation: Protocol "${parsed.protocol}" is forbidden. Only HTTP and HTTPS are permitted.`,
      };
    }

    // 2. Credentials in URL check (e.g. http://user:pass@evil.com)
    if (parsed.username || parsed.password) {
      return {
        isSafe: false,
        reason: 'SSRF Violation: Embedded authentication credentials in URL are disallowed.',
      };
    }

    const rawHostname = parsed.hostname.toLowerCase();
    if (!rawHostname) {
      return { isSafe: false, reason: 'SSRF Violation: Missing target hostname.' };
    }

    // 3. Port Validation: Block dangerous internal service ports
    const port = parsed.port ? parseInt(parsed.port, 10) : parsed.protocol === 'https:' ? 443 : 80;
    if (blockedPorts.has(port)) {
      return {
        isSafe: false,
        reason: `SSRF Violation: Destination port ${port} is a restricted internal service port.`,
      };
    }

    // 4. Cloud Metadata Hostnames Check
    if (this.CLOUD_METADATA_HOSTS.has(rawHostname)) {
      return {
        isSafe: false,
        reason: `SSRF Protection: Access to cloud metadata hostname "${rawHostname}" is strictly blocked.`,
      };
    }

    // Check wildcard DNS domains resolving to metadata (e.g. 169.254.169.254.nip.io)
    if (
      /(?:^|\.)169[\.-]254[\.-]169[\.-]254(?:\.|$)/i.test(rawHostname) ||
      /(?:^|\.)100[\.-]100[\.-]100[\.-]200(?:\.|$)/i.test(rawHostname) ||
      rawHostname.endsWith('.metadata.google.internal') ||
      rawHostname.endsWith('.metadata.azure.com')
    ) {
      return {
        isSafe: false,
        reason: `SSRF Protection: Hostname "${rawHostname}" resolves to cloud metadata services and is blocked.`,
      };
    }

    // 5. Decode potential alternative IP encodings in hostname (hex, octal, dword)
    const canonicalDirectIp = this.parseCanonicalIp(rawHostname);
    if (canonicalDirectIp) {
      const ipCheck = this.isBlockedIp(canonicalDirectIp, allowLocalhost);
      if (ipCheck.blocked) {
        return {
          isSafe: false,
          reason: `SSRF Protection: ${ipCheck.reason}`,
        };
      }
    }

    // 6. Asynchronous DNS Resolution & DNS Rebinding Defense
    // Resolve all IPv4 and IPv6 records for the host
    const resolvedIps: string[] = [];
    if (!canonicalDirectIp && rawHostname !== 'localhost') {
      try {
        const lookupResults = await dns.promises.lookup(rawHostname, { all: true });
        for (const res of lookupResults) {
          resolvedIps.push(res.address);
          const check = this.isBlockedIp(res.address, allowLocalhost);
          if (check.blocked) {
            return {
              isSafe: false,
              reason: `SSRF Protection: Host "${rawHostname}" resolved to blocked IP ${res.address} (${check.reason}).`,
              resolvedIps,
            };
          }
        }
      } catch (dnsErr: any) {
        // DNS lookup failed: cannot connect anyway, but fail safely
        return {
          isSafe: false,
          reason: `Host resolution failed for "${rawHostname}": ${dnsErr.message}`,
        };
      }
    } else if (canonicalDirectIp) {
      resolvedIps.push(canonicalDirectIp);
    } else {
      resolvedIps.push('127.0.0.1');
    }

    return {
      isSafe: true,
      normalizedUrl: parsed.toString(),
      resolvedIps,
    };
  }

  /**
   * Sanitizes outgoing request headers by stripping dangerous hop-by-hop
   * and host-override headers that could bypass reverse proxy security.
   */
  public static sanitizeProxyHeaders(inputHeaders: Record<string, any> = {}): Record<string, string> {
    const clean: Record<string, string> = {};
    const strippedKeys = new Set([
      'host',
      'x-forwarded-host',
      'x-forwarded-for',
      'x-forwarded-proto',
      'x-real-ip',
      'cf-connecting-ip',
      'true-client-ip',
      'x-custom-ip-authorization',
      'transfer-encoding',
      'connection',
      'keep-alive',
      'proxy-authenticate',
      'proxy-authorization',
      'te',
      'trailer',
      'upgrade',
    ]);

    for (const [key, value] of Object.entries(inputHeaders)) {
      if (key && !strippedKeys.has(key.toLowerCase()) && value !== undefined && value !== null) {
        clean[key] = String(value);
      }
    }

    return clean;
  }
}
