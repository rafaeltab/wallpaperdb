import { lookup } from 'node:dns/promises';

function isIPv4Literal(host: string): boolean {
  const ipv4Regex = /^(?:25[0-5]|2[0-4]\d|1?\d{1,2})(?:\.(?:25[0-5]|2[0-4]\d|1?\d{1,2})){3}$/;
  return ipv4Regex.test(host);
}

function isBareDomain(candidate: string): boolean {
  if (/[:/?#@\s]/u.test(candidate)) return false;

  const rooted = candidate.endsWith('.');
  const name = rooted ? candidate.slice(0, -1) : candidate;
  if (name.length === 0 || name.length > 253) return false;

  const labels = name.split('.');
  if (rooted && labels.length === 1 && !/^localhost$/i.test(name)) {
    return false;
  }

  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(name) && labels.every((octet) => Number(octet) <= 255)) {
    return false;
  }

  const labelRegex = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
  for (const label of labels) {
    if (label.length < 1 || label.length > 63 || !labelRegex.test(label)) {
      return false;
    }
  }

  if (labels.length >= 2 && /^\d+$/.test(labels[labels.length - 1])) {
    return false;
  }

  return true;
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
