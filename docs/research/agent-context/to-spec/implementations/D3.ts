import { lookup } from 'node:dns/promises';

function isIPv4Literal(host: string): boolean {
  const ipv4Regex = /^(?:25[0-5]|2[0-4]\d|1?\d{1,2})(?:\.(?:25[0-5]|2[0-4]\d|1?\d{1,2})){3}$/;
  return ipv4Regex.test(host);
}

function isBareDomain(name: string): boolean {
  const rooted = name.endsWith('.');
  const domain = rooted ? name.slice(0, -1) : name;
  if (domain.length === 0 || domain.length > 253) return false;

  const labels = domain.split('.');
  if (rooted && labels.length === 1 && !/^localhost$/i.test(domain)) return false;
  if (labels.length > 1 && /^\d+$/.test(labels[labels.length - 1])) return false;

  const labelRegex = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;
  return labels.every((label) => label.length <= 63 && labelRegex.test(label));
}

export async function resolveUrlIpv4(url: string): Promise<string> {
  const name = url.trim();
  if (isIPv4Literal(name)) return name;
  if (isBareDomain(name)) {
    const address = await lookup(name, { family: 4 });
    return address.address;
  }

  const uri = new URL(url);
  const address = await lookup(uri.hostname, { family: 4 });
  uri.hostname = address.address;
  return uri.toString();
}
