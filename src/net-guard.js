'use strict';
/**
 * Outbound URL guard for webhook targets (SSRF protection).
 *
 * A webhook URL comes from channel config or an environment variable, so it
 * must never point the server at loopback, private, link-local (cloud
 * metadata), multicast or otherwise reserved addresses.
 *
 * Hosts listed in WEBHOOK_ALLOWED_HOSTS (comma separated, e.g.
 * "127.0.0.1,localhost" for a local dev receiver) skip the guard.
 */
const net = require('net');
const dns = require('dns');

const BLOCKED = new net.BlockList();
for (const [addr, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) BLOCKED.addSubnet(addr, bits, 'ipv4');
for (const [addr, bits] of [
  ['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96],
]) BLOCKED.addSubnet(addr, bits, 'ipv6');

const strip = (h) => String(h || '').trim().replace(/^\[|\]$/g, '').toLowerCase();

function allowedHosts(env = process.env) {
  return new Set(String(env.WEBHOOK_ALLOWED_HOSTS || '').split(',').map(strip).filter(Boolean));
}

/** True for loopback, private, link-local, multicast and reserved IP addresses. */
function isBlockedAddress(address) {
  const a = strip(address);
  const family = net.isIP(a);
  if (family === 4) return BLOCKED.check(a, 'ipv4');
  if (family === 6) {
    const mapped = a.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return BLOCKED.check(mapped[1], 'ipv4');
    return BLOCKED.check(a, 'ipv6');
  }
  return true;
}

/** URL-shape checks that need no DNS lookup: protocol, credentials, literal IPs, local names. */
function validateWebhookUrlSync(rawUrl, env = process.env) {
  let u;
  try { u = new URL(String(rawUrl)); } catch (err) { throw new Error('Webhook URL is not a valid absolute URL', { cause: err }); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Webhook URL must use http or https');
  if (u.username || u.password) throw new Error('Webhook URL must not contain credentials');
  const host = strip(u.hostname);
  if (!host) throw new Error('Webhook URL must include a hostname');
  if (allowedHosts(env).has(host)) return u;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error(`Webhook host "${host}" is a local name; list it in WEBHOOK_ALLOWED_HOSTS if that is intended`);
  }
  if (net.isIP(host) && isBlockedAddress(host)) {
    throw new Error(`Webhook host ${host} is a private, loopback or reserved address; list it in WEBHOOK_ALLOWED_HOSTS if that is intended`);
  }
  return u;
}

/** Full check, including DNS: every address the host resolves to must be public. */
async function assertSafeWebhookUrl(rawUrl, { env = process.env, lookup = dns.promises.lookup } = {}) {
  const u = validateWebhookUrlSync(rawUrl, env);
  const host = strip(u.hostname);
  if (allowedHosts(env).has(host)) return u;
  if (net.isIP(host)) return u; // already checked synchronously
  let addrs;
  try { addrs = await lookup(host, { all: true, verbatim: true }); } catch (err) {
    throw new Error(`Webhook host "${host}" could not be resolved: ${err.code || err.message}`, { cause: err });
  }
  if (!Array.isArray(addrs) || !addrs.length) throw new Error(`Webhook host "${host}" did not resolve`);
  for (const a of addrs) {
    if (isBlockedAddress(a.address)) throw new Error(`Webhook host "${host}" resolves to a private, loopback or reserved address (${a.address})`);
  }
  return u;
}

module.exports = { assertSafeWebhookUrl, validateWebhookUrlSync, isBlockedAddress };
