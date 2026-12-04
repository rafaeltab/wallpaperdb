import { lookup } from 'node:dns/promises';

function isIPv4Literal(host: string): boolean {
  const ipv4Regex = /^(?:25[0-5]|2[0-4]\d|1?\d{1,2})(?:\.(?:25[0-5]|2[0-4]\d|1?\d{1,2})){3}$/;
  return ipv4Regex.test(host);
}

function isBareHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253 || /[:/?#@\s]/u.test(host)) {
    return false;
  }

  const labels = host.split('.');
  const labelRegex = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;

  if (labels.some((label) => label.length > 63 || !labelRegex.test(label))) {
    return false;
  }

  return labels.length === 1 || !/^\d+$/.test(labels[labels.length - 1]);
}

export async function resolveUrlIpv4(input: string): Promise<string> {
  const trimmed = input.trim();
  if (isIPv4Literal(trimmed)) return trimmed;

  const isAbsolute = trimmed.endsWith('.');
  const bareHostname = isAbsolute ? trimmed.slice(0, -1) : trimmed;

  if (
    isBareHostname(bareHostname) &&
    (!isAbsolute || bareHostname.includes('.') || /^localhost$/i.test(bareHostname))
  ) {
    const { address } = await lookup(trimmed, { family: 4 });
    return address;
  }

  const uri = new URL(input);
  const { address } = await lookup(uri.hostname, { family: 4 });
  uri.hostname = address;
  return uri.toString();
}
