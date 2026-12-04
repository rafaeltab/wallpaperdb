import { lookup } from 'node:dns/promises';

function isIPv4Literal(host: string): boolean {
  const ipv4Regex = /^(?:25[0-5]|2[0-4]\d|1?\d{1,2})(?:\.(?:25[0-5]|2[0-4]\d|1?\d{1,2})){3}$/;
  return ipv4Regex.test(host);
}

function isBareDomain(candidate: string): boolean {
  const rooted = candidate.endsWith('.');
  const name = rooted ? candidate.slice(0, -1) : candidate;
  if (!name || name.length > 253 || /\s/u.test(name)) return false;

  const labels = name.split('.');
  if (rooted && labels.length === 1 && !/^localhost$/i.test(name)) return false;
  if (labels.length >= 2 && /^\d+$/.test(labels[labels.length - 1])) return false;

  const labelRegex = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u;
  return labels.every((label) => label.length <= 63 && labelRegex.test(label));
}

export async function resolveUrlIpv4(url: string): Promise<string> {
  const candidate = url.trim();
  if (isIPv4Literal(candidate)) return candidate;
  if (isBareDomain(candidate)) {
    const address = await lookup(candidate, { family: 4 });
    return address.address;
  }

  const uri = new URL(url);
  const address = await lookup(uri.hostname, { family: 4 });
  uri.hostname = address.address;
  return uri.toString();
}
