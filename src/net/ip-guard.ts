/**
 * Shared IP classification guard using Node's native net.BlockList.
 * Handles brackets, zone IDs, IPv4-mapped IPv6 (::ffff:...), and IPv4-compatible IPv6 (::...).
 */

import { BlockList, isIP } from 'node:net'

const BLOCKED_IPS = new BlockList()
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  BLOCKED_IPS.addSubnet(net, prefix, 'ipv4')
}
BLOCKED_IPS.addAddress('::', 'ipv6')
BLOCKED_IPS.addAddress('::1', 'ipv6')
BLOCKED_IPS.addSubnet('fc00::', 7, 'ipv6')
BLOCKED_IPS.addSubnet('fe80::', 10, 'ipv6')
BLOCKED_IPS.addSubnet('ff00::', 8, 'ipv6')

const LOOPBACK_IPS = new BlockList()
LOOPBACK_IPS.addSubnet('127.0.0.0', 8, 'ipv4')
LOOPBACK_IPS.addAddress('::1', 'ipv6')

function cleanIp(ip: string): string {
  let clean = ip.trim().toLowerCase()
  if (clean.startsWith('[') && clean.endsWith(']')) {
    clean = clean.slice(1, -1)
  }
  const zoneIdx = clean.indexOf('%')
  if (zoneIdx !== -1) {
    clean = clean.slice(0, zoneIdx)
  }
  return clean
}

/** Extracts an embedded IPv4 address from a deprecated IPv4-compatible IPv6 (::a.b.c.d / 0:0:0:0:0:0:x:y). */
function extractIpv4Compatible(clean: string): string | null {
  const m = /^(?:0*:){0,5}:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(clean)
  if (m?.[1] && isIP(m[1]) === 4) return m[1]
  return null
}

/** True when `ip` is unparseable or belongs to loopback, private, CGNAT, link-local, multicast, or reserved ranges. */
export function isBlockedIp(ip: string): boolean {
  const clean = cleanIp(ip)
  const version = isIP(clean)
  if (version === 4) return BLOCKED_IPS.check(clean, 'ipv4')
  if (version === 6) {
    if (BLOCKED_IPS.check(clean, 'ipv6')) return true
    const compat = extractIpv4Compatible(clean)
    return compat ? BLOCKED_IPS.check(compat, 'ipv4') : false
  }
  return true
}

/** True for IPv4 127.0.0.0/8, IPv6 ::1, and IPv4-mapped/compatible loopback forms. */
export function isLoopbackIp(ip: string): boolean {
  const clean = cleanIp(ip)
  const version = isIP(clean)
  if (version === 4) return LOOPBACK_IPS.check(clean, 'ipv4')
  if (version === 6) {
    if (LOOPBACK_IPS.check(clean, 'ipv6')) return true
    const compat = extractIpv4Compatible(clean)
    return compat ? LOOPBACK_IPS.check(compat, 'ipv4') : false
  }
  return false
}
