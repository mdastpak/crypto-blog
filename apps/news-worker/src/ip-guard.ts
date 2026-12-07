import { isIP } from "node:net";

export const METADATA_IP = "169.254.169.254";

function ipToNumber(ip: string): number | null {
  if (isIP(ip) !== 4) return null;
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4) return null;
  if (parts.some((p) => p < 0 || p > 255)) return null;
  return (parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!;
}

function ipv6ToBuffer(ip: string): Buffer | null {
  if (isIP(ip) !== 6) return null;
  try {
    const addr = Buffer.alloc(16);
    let offset = 0;
    const parts = ip.split(":");
    if (parts.length > 8) return null;
    
    // Handle :: compression
    const emptyIndex = parts.indexOf("");
    if (emptyIndex !== -1) {
      const beforeEmpty = parts.slice(0, emptyIndex);
      const afterEmpty = parts.slice(emptyIndex + 1).filter((p) => p !== "");
      const missingGroups = 8 - beforeEmpty.length - afterEmpty.length;
      const expanded = [...beforeEmpty, ...Array(missingGroups).fill("0"), ...afterEmpty];
      for (const part of expanded) {
        const val = parseInt(part, 16);
        if (isNaN(val) || val > 0xffff) return null;
        addr.writeUInt16BE(val, offset);
        offset += 2;
      }
    } else {
      for (const part of parts) {
        const val = parseInt(part, 16);
        if (isNaN(val) || val > 0xffff) return null;
        addr.writeUInt16BE(val, offset);
        offset += 2;
      }
    }
    return addr;
  } catch {
    return null;
  }
}

function inCIDR(ip: string, cidr: string): boolean {
  const cidrParts = cidr.split("/");
  const rangeIp = cidrParts[0];
  const maskBits = Number(cidrParts[1]);
  if (!rangeIp || !Number.isFinite(maskBits)) return false;
  if (isIP(ip) === 4 && isIP(rangeIp) === 4) {
    const ipNum = ipToNumber(ip);
    const rangeNum = ipToNumber(rangeIp);
    if (ipNum === null || rangeNum === null) return false;
    const mask = ~((1 << (32 - maskBits)) - 1);
    return (ipNum & mask) === (rangeNum & mask);
  }
  if (isIP(ip) === 6 && isIP(rangeIp) === 6) {
    const ipBuf = ipv6ToBuffer(ip);
    const rangeBuf = ipv6ToBuffer(rangeIp);
    if (!ipBuf || !rangeBuf) return false;
    const fullBytes = Math.floor(maskBits / 8);
    const remBits = maskBits % 8;
    for (let i = 0; i < fullBytes; i++) {
      if (ipBuf[i] !== rangeBuf[i]) return false;
    }
    if (remBits > 0) {
      const mask = 0xff << (8 - remBits);
      if (fullBytes >= ipBuf.length || fullBytes >= rangeBuf.length) return false;
      return (ipBuf[fullBytes]! & mask) === (rangeBuf[fullBytes]! & mask);
    }
    return true;
  }
  return false;
}

const PRIVATE_CIDRS = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "100.64.0.0/10",
  "fc00::/7",
  "fe80::/10",
  "::1/128",
  "::/128",
  "0.0.0.0/32",
];

export function isPrivateAddress(ip: string): boolean {
  if (ip === METADATA_IP) return true;
  return PRIVATE_CIDRS.some((cidr) => inCIDR(ip, cidr));
}

export async function resolveAndCheck(
  host: string,
  allowPrivate: boolean,
): Promise<{ address: string; family: 4 | 6 }> {
  const { promises: dns } = await import("node:dns");
  const results: { address: string; family: 4 | 6 }[] = [];
  
  try {
    const ipv4 = await dns.resolve4(host);
    for (const address of ipv4) {
      if (isPrivateAddress(address)) continue;
      results.push({ address, family: 4 });
    }
  } catch {
    // ignore
  }
  
  try {
    const ipv6 = await dns.resolve6(host);
    for (const address of ipv6) {
      if (isPrivateAddress(address)) continue;
      results.push({ address, family: 6 });
    }
  } catch {
    // ignore
  }
  
  if (results.length === 0) {
    if (allowPrivate) {
      try {
        const ipv4 = await dns.resolve4(host);
        for (const address of ipv4) {
          results.push({ address, family: 4 });
        }
      } catch {
        // ignore
      }
      try {
        const ipv6 = await dns.resolve6(host);
        for (const address of ipv6) {
          results.push({ address, family: 6 });
        }
      } catch {
        // ignore
      }
    }
    if (results.length === 0) {
      throw new Error(`all resolved addresses for ${host} are private or loopback`);
    }
  }
  return results[0]!;
}