import { lookup } from 'node:dns/promises';

function isIPv4Literal(host: string): boolean {
  const ipv4Regex = /^(?:25[0-5]|2[0-4]\d|1?\d{1,2})(?:\.(?:25[0-5]|2[0-4]\d|1?\d{1,2})){3}$/;
  return ipv4Regex.test(host);
}

function isBareDomain(host: string): boolean {
  const rooted = host.endsWith('.');
  const name = rooted ? host.slice(0, -1) : host;

  if (name.length === 0 || name.length > 253) return false;

  const labels = name.split('.');
  if (labels.length === 1 && rooted && name.toLowerCase() !== 'localhost') {
    return false;
  }

  if (labels.length > 1 && /^\d+$/.test(labels[labels.length - 1])) {
    return false;
  }

  const labelRegex = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
  return labels.every((label) => label.length <= 63 && labelRegex.test(label));
}

export async function resolveUrlIpv4(input: string): Promise<string> {
  const host = input.trim();

  if (isIPv4Literal(host)) return host;

  if (isBareDomain(host)) {
    const { address } = await lookup(host, { family: 4 });
    return address;
  }

  const uri = new URL(input);
  const { address } = await lookup(uri.hostname, { family: 4 });
  uri.hostname = address;
  return uri.toString();
}
