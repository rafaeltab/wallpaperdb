import { lookup } from 'node:dns/promises';

const ipv4Literal = /^(?:25[0-5]|2[0-4]\d|1?\d{1,2})(?:\.(?:25[0-5]|2[0-4]\d|1?\d{1,2})){3}$/;
const dnsLabel = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?$/u;

function isBareDomain(host: string): boolean {
  const rooted = host.endsWith('.');
  const name = rooted ? host.slice(0, -1) : host;
  if (name.length === 0 || name.length > 253) return false;

  const labels = name.split('.');
  if (!labels.every((label) => label.length <= 63 && dnsLabel.test(label))) return false;

  if (labels.length === 1) return !rooted || /^localhost$/i.test(name);
  return !/^\d+$/.test(labels[labels.length - 1]);
}

export async function resolveUrlIpv4(input: string): Promise<string> {
  const host = input.trim();
  if (ipv4Literal.test(host)) return host;
  if (isBareDomain(host)) {
    const result = await lookup(host, { family: 4 });
    return result.address;
  }

  const url = new URL(input);
  const result = await lookup(url.hostname, { family: 4 });
  url.hostname = result.address;
  return url.toString();
}
