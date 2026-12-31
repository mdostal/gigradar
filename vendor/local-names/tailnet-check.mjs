// The loud check for a tailnet name (PANT-4789, docs/local-names.md section 9).
// It really tries what must not work, and says "not checked" for what it could
// not try: that is never a pass. The front door runs it before a name opens and
// every ten minutes, and takes the name down when something fails.
import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';

/** A login nobody can have (.invalid is reserved for that). */
const STRANGER = 'stranger@local-names.invalid';
const PUBLIC_RESOLVERS = ['1.1.1.1', '8.8.8.8'];

/**
 * GET with exactly these headers; the status, or null when nothing answered.
 * The time limit is for the whole answer: an app that drips bytes gets no more.
 */
function ask(options, timeout = 3000) {
  return new Promise((resolve) => {
    const req = http.get({ ...options, agent: false }, (res) => {
      resolve(res.statusCode);
      req.destroy();
    });
    const timer = setTimeout(() => req.destroy(), timeout);
    req.on('error', () => resolve(null));
    req.on('close', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

function answersAt(host, port, timeout = 1000) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const end = (v) => {
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeout, () => end(false));
    s.on('connect', () => end(true));
    s.on('error', () => end(false));
  });
}

/** True for an address only a tailnet uses (100.64.0.0/10, fd7a:115c:a1e0::/48). */
export function isTailnetAddress(ip) {
  const v4 = /^100\.(\d+)\./.exec(ip);
  if (v4) return Number(v4[1]) >= 64 && Number(v4[1]) <= 127;
  return ip.toLowerCase().startsWith('fd7a:115c:a1e0:');
}

/** The addresses public DNS gives for a name: [] for none, null when it could not be asked. */
export async function publicAddresses(host, servers = PUBLIC_RESOLVERS) {
  const lookups = servers.flatMap((server) => {
    const r = new dns.Resolver({ timeout: 2000, tries: 1 });
    r.setServers([server]);
    return ['resolve4', 'resolve6'].map((q) =>
      r[q](host).catch((e) => (['ENOTFOUND', 'ENODATA'].includes(e.code) ? [] : null))
    );
  });
  const answers = await Promise.all(lookups);
  const found = answers.filter(Boolean).flat();
  if (found.length) return found;
  return answers.includes(null) ? null : [];
}

function networkAddresses() {
  return Object.entries(os.networkInterfaces()).flatMap(([dev, list]) =>
    list
      .filter((a) => !a.internal)
      .map((a) => (a.address.startsWith('fe80:') ? `${a.address}%${dev}` : a.address))
  );
}

/**
 * Check one name that is up. Returns [{ id, result, required?, text }], result
 * `passed`, `failed` or `not_checked`. A `required` line that is not checked
 * keeps the name closed.
 */
export async function checkTailnetName({
  entry,
  host,
  owner,
  socket,
  addresses = networkAddresses(),
  lookup = publicAddresses
}) {
  const url = new URL(entry.url);
  const path = entry.health || '/';
  const someone = owner || STRANGER;
  const viaDevice = (headers) =>
    ask({
      socketPath: socket,
      path,
      headers: { host, 'x-local-names-node': entry.name, ...headers }
    });

  const refused = async (id, what, expected, status) => {
    const got = await status;
    const result = got === null ? 'not_checked' : expected.includes(got) ? 'passed' : 'failed';
    const end = {
      passed: 'is refused',
      failed: `got through (answer ${got})`,
      not_checked: 'could not be tried'
    };
    return { id, result, required: true, text: `${what} ${end[result]}` };
  };

  const closedPort = async () => {
    const port = Number(url.port) || 80;
    const answers = await Promise.all(addresses.map((a) => answersAt(a, port)));
    const open = addresses.filter((_, i) => answers[i]);
    return {
      id: 'loopback-only',
      result: open.length ? 'failed' : 'passed',
      required: true,
      text: open.length
        ? `the app's own port answers on the network (${open.join(', ')}), past the front door`
        : "the app's own port is closed on this computer's network addresses"
    };
  };

  const notPublic = async () => {
    const id = 'not-public';
    if (host.split('.').slice(-2).join('.') !== 'ts.net')
      return { id, result: 'not_checked', text: 'public DNS was not asked: not a ts.net name' };
    const found = await lookup(host).catch(() => null);
    if (found === null)
      return { id, result: 'not_checked', text: 'public DNS could not be asked about this name' };
    const open = found.filter((ip) => !isTailnetAddress(ip));
    return {
      id,
      result: open.length ? 'failed' : 'passed',
      text: open.length
        ? `the name has a public internet address (${open.join(', ')}): Funnel may be on for it`
        : 'the name has no public internet address'
    };
  };

  return Promise.all([
    refused(
      'stranger',
      'a login that is not allowed',
      [403],
      viaDevice({ 'tailscale-user-login': STRANGER })
    ),
    refused('nobody', 'a visitor without a login', [403], viaDevice({})),
    refused(
      'funnel',
      'a request from the open internet (Funnel)',
      [403],
      viaDevice({ 'tailscale-user-login': someone, 'tailscale-funnel-request': '?1' })
    ),
    refused(
      'other-host',
      "another site's address",
      [421],
      viaDevice({ 'tailscale-user-login': someone, host: 'other.example' })
    ),
    refused(
      'past-the-front-door',
      "the app asked directly, with a made-up login and without the front door's proof,",
      [421, 403],
      ask({
        host: url.hostname.replace(/^\[|\]$/g, ''),
        port: url.port || 80,
        path,
        headers: { host, 'tailscale-user-login': someone }
      })
    ),
    closedPort(),
    notPublic()
  ]);
}

/** What no check on this computer can try. The CLI always says so. */
export const NOT_CHECKED_HERE =
  "a real try from a device outside the tailnet, and from another person's device on it: do that once from such a device";
