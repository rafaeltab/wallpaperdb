import { lookup } from 'node:dns/promises';

/**
 * Determine if a host is already an IPv4 address.
 */
function isIPv4Literal(host: string): boolean {
  // Fast path for IPv4
  const ipv4Regex = /^(?:25[0-5]|2[0-4]\d|1?\d{1,2})(?:\.(?:25[0-5]|2[0-4]\d|1?\d{1,2})){3}$/;
  return ipv4Regex.test(host);
}

function isBareDomain(input: string): boolean {
  if (typeof input !== 'string') return false;
  const domain = input.trim();
  if (domain.length > 253) return false;
  const labels = domain.split('.');
  // Single-label names are exempt from the numeric final-label rule.
  if (labels.length > 1 && /^\d+$/.test(labels[labels.length - 1])) return false;

  const labelRegex = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
  return labels.every((label) => label.length <= 63 && labelRegex.test(label));
}
export async function resolveUrlIpv4(url: string): Promise<string> {
  if (isIPv4Literal(url)) return url;
  if (isBareDomain(url)) {
    const address = await lookup(url, { family: 4 });
    return address.address;
  }

  const uri = new URL(url);
  const hostName = uri.hostname;

  const address = await lookup(hostName, { family: 4 });
  uri.hostname = address.address;
  return uri.toString();
}
