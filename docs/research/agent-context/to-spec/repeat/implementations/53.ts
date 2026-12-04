import { lookup } from 'node:dns/promises';

function isIPv4Literal(host: string): boolean {
  const ipv4Regex = /^(?:25[0-5]|2[0-4]\d|1?\d{1,2})(?:\.(?:25[0-5]|2[0-4]\d|1?\d{1,2})){3}$/;
  return ipv4Regex.test(host);
}

function isBareDomain(host: string): boolean {
  if (/[:/?#@\s]/u.test(host)) return false;

  const rooted = host.endsWith('.');
  const name = rooted ? host.slice(0, -1) : host;
  if (name.length === 0 || name.length > 253) return false;

  const labels = name.split('.');
  if (rooted && labels.length === 1 && !/^localhost$/i.test(name)) {
    return false;
  }

  const labelRegex = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
  for (const label of labels) {
    if (label.length > 63 || !labelRegex.test(label)) return false;
  }

  if (labels.length >= 2 && /^\d+$/.test(labels[labels.length - 1])) {
    return false;
  }

  return true;
}

export async function resolveUrlIpv4(url: string): Promise<string> {
  const bareInput = url.trim();
  if (isIPv4Literal(bareInput)) return bareInput;

  if (isBareDomain(bareInput)) {
    const address = await lookup(bareInput, { family: 4 });
    return address.address;
  }

  const uri = new URL(url);
  const address = await lookup(uri.hostname, { family: 4 });
  uri.hostname = address.address;
  return uri.toString();
}
