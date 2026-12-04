import { lookup } from 'node:dns/promises';

function isIPv4Literal(host: string): boolean {
  const ipv4Regex = /^(?:25[0-5]|2[0-4]\d|1?\d{1,2})(?:\.(?:25[0-5]|2[0-4]\d|1?\d{1,2})){3}$/;
  return ipv4Regex.test(host);
}

function isBareDomain(candidate: string): boolean {
  const isAbsolute = candidate.endsWith('.');
  const name = isAbsolute ? candidate.slice(0, -1) : candidate;
  if (name.length === 0 || name.length > 253) return false;

  const labels = name.split('.');
  const labelRegex = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;

  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || !labelRegex.test(label)) {
      return false;
    }
  }

  if (labels.length === 1) {
    return !isAbsolute || /^localhost$/i.test(name);
  }

  return !/^\d+$/.test(labels[labels.length - 1]);
}

export async function resolveUrlIpv4(url: string): Promise<string> {
  const candidate = url.trim();
  if (isIPv4Literal(candidate)) return candidate;

  if (isBareDomain(candidate)) {
    const { address } = await lookup(candidate, { family: 4 });
    return address;
  }

  const uri = new URL(url);
  const { address } = await lookup(uri.hostname, { family: 4 });
  uri.hostname = address;
  return uri.toString();
}
