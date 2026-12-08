/**
 * Защита от SSRF (Server-Side Request Forgery):
 * разрешает доступ только к публичным внешним HTTP/HTTPS сайтам и блокирует
 * обращения к localhost, домашней/внутренней сети, link-local и подставным DNS-записям.
 */

import dns from "node:dns/promises";
import net from "node:net";

export type DnsLookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

export interface SsrfCheckResult {
  allowed: boolean;
  reason?: string;
  resolvedAddresses?: string[];
  normalizedUrl?: string;
}

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".localdomain",
];

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    acc = ((acc << 8) | octet) >>> 0;
  }
  return acc;
}

function inCidrV4(addr: number, baseIp: string, prefixBits: number): boolean {
  const base = parseIpv4ToUint32(baseIp);
  if (base === null) return false;
  const mask = prefixBits === 0 ? 0 : (~0 << (32 - prefixBits)) >>> 0;
  return (addr & mask) >>> 0 === (base & mask) >>> 0;
}

function isPrivateOrReservedIpv4Uint(addr: number): boolean {
  return (
    inCidrV4(addr, "0.0.0.0", 8) || // Текущая/неопределённая сеть
    inCidrV4(addr, "10.0.0.0", 8) || // Частная сеть класса A
    inCidrV4(addr, "100.64.0.0", 10) || // CGNAT провайдера
    inCidrV4(addr, "127.0.0.0", 8) || // Loopback (сам компьютер)
    inCidrV4(addr, "169.254.0.0", 16) || // Link-local и облачные metadata (169.254.169.254)
    inCidrV4(addr, "172.16.0.0", 12) || // Частная сеть 172.16.0.0 - 172.31.255.255
    inCidrV4(addr, "192.0.0.0", 24) || // IETF Protocol Assignments
    inCidrV4(addr, "192.0.2.0", 24) || // TEST-NET-1
    inCidrV4(addr, "192.168.0.0", 16) || // Домашние роутеры и локальные сети
    inCidrV4(addr, "198.18.0.0", 15) || // Тестовые сети связи
    inCidrV4(addr, "198.51.100.0", 24) || // TEST-NET-2
    inCidrV4(addr, "203.0.113.0", 24) || // TEST-NET-3
    inCidrV4(addr, "224.0.0.0", 4) || // Multicast
    inCidrV4(addr, "240.0.0.0", 4) // Reserved + Broadcast 255.255.255.255
  );
}

function expandIpv6ToGroups(rawIp: string): number[] | null {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1);
  }
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }

  // Обработка встроенного IPv4 хвоста (например, ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(":");
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes(".")) {
    const v4Uint = parseIpv4ToUint32(ip.slice(lastColon + 1));
    if (v4Uint === null) return null;
    const high = ((v4Uint >>> 16) & 0xffff).toString(16);
    const low = (v4Uint & 0xffff).toString(16);
    ip = `${ip.slice(0, lastColon)}:${high}:${low}`;
  }

  const halves = ip.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const chunks = side.split(":");
    const nums: number[] = [];
    for (const chunk of chunks) {
      if (!/^[0-9a-f]{1,4}$/.test(chunk)) return null;
      nums.push(parseInt(chunk, 16));
    }
    return nums;
  };

  const left = parseSide(halves[0]);
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSide(halves[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  let clean = rawIp.trim();
  if (clean.startsWith("[") && clean.endsWith("]")) {
    clean = clean.slice(1, -1);
  }
  const zoneIdx = clean.indexOf("%");
  const withoutZone = zoneIdx !== -1 ? clean.slice(0, zoneIdx) : clean;

  const ipVersion = net.isIP(withoutZone);
  if (ipVersion === 4) {
    const uint = parseIpv4ToUint32(withoutZone);
    return uint === null ? true : isPrivateOrReservedIpv4Uint(uint);
  }

  if (ipVersion === 6) {
    const g = expandIpv6ToGroups(withoutZone);
    if (!g) return true;

    const allZeroPrefix6 =
      g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;

    // :: (неопределённый адрес) и ::1 (loopback)
    if (allZeroPrefix6 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) {
      return true;
    }

    // IPv4-mapped IPv6 (::ffff:a.b.c.d) или IPv4-compatible (::a.b.c.d)
    if (allZeroPrefix6 && (g[5] === 0xffff || g[5] === 0)) {
      const v4Uint = (((g[6] << 16) >>> 0) | g[7]) >>> 0;
      return isPrivateOrReservedIpv4Uint(v4Uint);
    }

    // Unique local (fc00::/7)
    if ((g[0] & 0xfe00) === 0xfc00) return true;
    // Link-local (fe80::/10)
    if ((g[0] & 0xffc0) === 0xfe80) return true;
    // Multicast (ff00::/8)
    if ((g[0] & 0xff00) === 0xff00) return true;
    // Documentation (2001:db8::/32)
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

    return false;
  }

  // Невалидный IP трактуется безопасно (блокируется)
  return true;
}

const defaultDnsLookup: DnsLookupFn = async (hostname: string) => {
  return dns.lookup(hostname, { all: true, verbatim: true });
};

export async function validatePublicUrl(
  rawUrl: string,
  lookupFn: DnsLookupFn = defaultDnsLookup
): Promise<SsrfCheckResult> {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return { allowed: false, reason: "Пустой URL" };
  }
  if (rawUrl.length > 2048) {
    return { allowed: false, reason: "URL превышает максимальную длину (2048 символов)" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { allowed: false, reason: "Некорректный синтаксис URL" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return {
      allowed: false,
      reason: `Недопустимый протокол '${parsed.protocol}' (разрешены только http/https)`,
    };
  }

  if (parsed.username || parsed.password) {
    return {
      allowed: false,
      reason: "URL со встроенными логином или паролем запрещён",
    };
  }

  let hostname = parsed.hostname.toLowerCase();
  if (hostname.endsWith(".")) {
    hostname = hostname.slice(0, -1);
  }
  const bareHost =
    hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;

  if (
    bareHost === "localhost" ||
    BLOCKED_HOST_SUFFIXES.some((suffix) => bareHost.endsWith(suffix))
  ) {
    return {
      allowed: false,
      reason: `Обращение к внутреннему хосту '${bareHost}' запрещено политикой SSRF`,
    };
  }

  // Если в URL передан прямой IP-адрес
  if (net.isIP(bareHost) !== 0) {
    if (isPrivateOrReservedIp(bareHost)) {
      return {
        allowed: false,
        reason: `Обращение к внутреннему/зарезервированному IP '${bareHost}' запрещено`,
        resolvedAddresses: [bareHost],
      };
    }
    return {
      allowed: true,
      normalizedUrl: parsed.toString(),
      resolvedAddresses: [bareHost],
    };
  }

  // Разрешаем домен через DNS и проверяем ВСЕ возвращённые IP-адреса
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookupFn(bareHost);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      allowed: false,
      reason: `Не удалось разрешить DNS для '${bareHost}': ${msg}`,
    };
  }

  if (!records || records.length === 0) {
    return {
      allowed: false,
      reason: `DNS не вернул ни одного IP-адреса для '${bareHost}'`,
    };
  }

  const addresses = records.map((r) => r.address);
  for (const addr of addresses) {
    if (isPrivateOrReservedIp(addr)) {
      return {
        allowed: false,
        reason: `Домен '${bareHost}' разрешился во внутренний IP '${addr}' (защита от DNS rebinding / SSRF)`,
        resolvedAddresses: addresses,
      };
    }
  }

  return {
    allowed: true,
    normalizedUrl: parsed.toString(),
    resolvedAddresses: addresses,
  };
}
