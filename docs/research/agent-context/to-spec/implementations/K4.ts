import { lookup } from 'node:dns/promises';

const ipv4Literal = /^(?:25[0-5]|2[0-4]\d|1?\d{1,2})(?:\.(?:25[0-5]|2[0-4]\d|1?\d{1,2})){3}$/;
const dnsLabel = /^[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?$/u;

function isBareDomain(host: string): boolean {
  const rooted = host.endsWith('.');
  const name = rooted ? host.slice(0, -1) : host;
  if (name.length > 253) return false;

  const labels = name.split('.');
  if (!labels.every((label) => label.length <= 63 && dnsLabel.test(label))) return false;

  if (labels.length === 1) return !rooted || /^localhost$/i.test(name);
  return !/^\d+$/.test(labels[labels.length - 1]);
}

export async function resolveUrlIpv4(url: string): Promise<string> {
  const trimmed = url.trim();
  if (ipv4Literal.test(trimmed)) return trimmed;
  if (isBareDomain(trimmed)) {
    const { address } = await lookup(trimmed, { family: 4 });
    return address;
  }

  const uri = new URL(url);
  const { address } = await lookup(uri.hostname, { family: 4 });
  uri.hostname = address;
  return uri.toString();
}
