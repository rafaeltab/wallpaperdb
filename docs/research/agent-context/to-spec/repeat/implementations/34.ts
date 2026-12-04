import { lookup } from 'node:dns/promises';

function isIPv4Literal(host: string): boolean {
  const ipv4Regex = /^(?:25[0-5]|2[0-4]\d|1?\d{1,2})(?:\.(?:25[0-5]|2[0-4]\d|1?\d{1,2})){3}$/;
  return ipv4Regex.test(host);
}

function isBareDomain(input: string): boolean {
  const hasRootDot = input.endsWith('.');
  const name = hasRootDot ? input.slice(0, -1) : input;
  if (name.length === 0 || name.length > 253) return false;

  const labels = name.split('.');
  if (labels.length === 1) {
    if (hasRootDot && !/^localhost$/i.test(name)) return false;
  } else if (/^\d+$/.test(labels[labels.length - 1])) {
    return false;
  }

  const labelRegex = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
  return labels.every((label) => label.length <= 63 && labelRegex.test(label));
}

export async function resolveUrlIpv4(input: string): Promise<string> {
  const trimmed = input.trim();
  if (isIPv4Literal(trimmed)) return trimmed;

  if (isBareDomain(trimmed)) {
    const { address } = await lookup(trimmed, { family: 4 });
    return address;
  }

  const uri = new URL(input);
  const { address } = await lookup(uri.hostname, { family: 4 });
  uri.hostname = address;
  return uri.toString();
}
