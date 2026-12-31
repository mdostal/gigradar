// The switches for tailnet names, as a page at http://front-door.localhost
// (PANT-4789, docs/local-names.md section 9). Plain forms, no script. Only a
// page of this exact address may flip a switch.
import crypto from 'node:crypto';
import { setAllowed, setSwitch } from './tailnet-settings.mjs';

const STYLE = `:root{color-scheme:light dark}body{font:1rem/1.5 system-ui,sans-serif;max-width:44rem;margin:2rem auto;padding:0 1rem}
li{padding:.75rem 0;border-top:1px solid GrayText}ul{list-style:none;padding:0}form{display:inline}button,input{font:inherit;padding:.4rem .8rem;min-height:2.75rem}
h1{font-size:1.5rem}h2{font-size:1.15rem;margin-top:2rem}.row{display:flex;gap:1rem;justify-content:space-between;align-items:center;flex-wrap:wrap}p{margin:.25rem 0}`;
const STYLE_HASH = crypto.createHash('sha256').update(STYLE).digest('base64');
const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'content-security-policy': `default-src 'none'; style-src 'sha256-${STYLE_HASH}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  'x-frame-options': 'DENY',
  'x-content-type-options': 'nosniff',
  'cross-origin-opener-policy': 'same-origin',
  // Not no-referrer: a browser would then send `Origin: null` with our own forms.
  'referrer-policy': 'same-origin'
};

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** One sentence per state, for the page and the command line. */
export function stateText(app) {
  switch (app.state) {
    case 'off':
      return 'Off. Only this computer can open it.';
    case 'not_supported':
      return 'This app does not offer a tailnet name yet.';
    case 'needs_address':
      return 'This app is listed at "localhost". It needs 127.0.0.1 or [::1] there to get a tailnet name.';
    case 'not_ours':
      return 'The process listed for this app belongs to another user of this computer.';
    case 'not_on_windows':
      return 'Not available on Windows yet.';
    case 'no_helper':
      return 'On, but the tailnet helper is not installed. Run scripts/build-tailnet-node in Vulcan.';
    case 'starting':
      return 'Starting.';
    case 'signed_out':
      return 'Waiting for you to sign in to Tailscale.';
    case 'needs_approval':
      return 'Waiting for an admin of the tailnet to approve this device.';
    case 'needs_https':
      return 'HTTPS certificates are off for this tailnet. An admin turns them on once, under DNS in the Tailscale admin console.';
    case 'checking':
      return `Checking that only the right people can open it.${app.message ? ` Closed for now: ${app.message}.` : ''}`;
    case 'ready':
      return 'On.';
    case 'unsafe':
      return `Taken down, because the check failed: ${app.message}. Fix that, then turn it off and on.`;
    default:
      return `Not working: ${app.message || 'unknown reason'}. Trying again by itself.`;
  }
}

function button(action, fields, label) {
  const hidden = Object.entries(fields).map(
    ([k, v]) => `<input type="hidden" name="${k}" value="${esc(v)}">`
  );
  return `<form method="post" action="${action}">${hidden.join('')}<button>${esc(label)}</button></form>`;
}

export function renderPage({ apps, error, settings }) {
  const row = (a) => {
    const link =
      a.state === 'ready'
        ? `<p><a href="https://${esc(a.host)}">https://${esc(a.host)}</a></p>`
        : a.auth_url
          ? `<p><a href="${esc(a.auth_url)}" rel="noreferrer">Sign in to Tailscale</a></p>`
          : '';
    const key = a.key_error ? `<p>${esc(a.key_error)}</p>` : '';
    const flip =
      a.state === 'not_supported'
        ? ''
        : button(
            '/switch',
            { app: a.name, on: a.on ? 'no' : 'yes' },
            `Turn ${a.on ? 'off' : 'on'} ${a.name}`
          );
    return `<li><div class="row"><strong>${esc(a.name)}</strong>${flip}</div><p>${esc(stateText(a))}</p>${key}${link}</li>`;
  };
  const people = settings.allow.map(
    (l) =>
      `<li class="row"><span>${esc(l)}</span>${button('/people', { login: l, allow: 'no' }, `Remove ${l}`)}</li>`
  );
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Tailnet names</title><style>${STYLE}</style></head><body><main>
<h1>Tailnet names</h1>
<p>Turn an app on to open it from your other devices, at a private address on your tailnet. It is never open to the internet.</p>
${error ? `<p role="alert">${esc(error)}</p>` : ''}
<p>${settings.all ? 'New apps are turned on by themselves.' : 'New apps stay off.'}</p>
<p>${button('/switch', { app: '', on: 'yes' }, 'Turn on every app')} ${button('/switch', { app: '', on: 'no' }, 'Turn off every app')}</p>
<h2>Running apps</h2>
${apps.length ? `<ul>${apps.map(row).join('')}</ul>` : '<p>No app is running.</p>'}
<h2>Other people</h2>
<p>You can always open your own apps. Anybody else needs to be on this list.</p>
<ul>${people.join('')}</ul>
<form method="post" action="/people"><input type="hidden" name="allow" value="yes"><label>Tailnet login <input name="login" type="email" required></label> <button>Let this person in</button></form>
</main></body></html>`;
}

/** True when this Host is the front door's own page. */
export const isPageHost = (host) => /^front-door\.localhost(?::\d+)?$/i.test(host ?? '');

function form(req, max = 4096) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      body += c;
      if (body.length > max) reject(new Error('too long'));
    });
    req.on('end', () => resolve(new URLSearchParams(body)));
    req.on('error', reject);
  });
}

/** Answer a request for the page. The caller has checked Host and who connects. */
export async function servePage(req, res, { tailnet, stateDir }) {
  const send = (status, text, extra = {}) => {
    res.writeHead(status, { ...HEADERS, ...extra });
    res.end(req.method === 'HEAD' ? undefined : text);
  };
  const say = (status, text) =>
    send(status, `<!doctype html><title>Tailnet names</title><p>${esc(text)}</p>`);
  const route = req.url.split('?')[0];
  if (['GET', 'HEAD'].includes(req.method) && route === '/')
    return send(200, renderPage(await tailnet.status()));
  if (!['/switch', '/people'].includes(route)) return say(404, 'No such page.');
  if (req.method !== 'POST') return say(405, 'Use the buttons on the page.');
  const site = req.headers['sec-fetch-site'];
  if (
    req.headers.origin?.toLowerCase() !== `http://${req.headers.host.toLowerCase()}` ||
    (site && site !== 'same-origin') ||
    !/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] ?? '')
  )
    return say(403, 'Only this page itself can change these switches.');
  try {
    const f = await form(req);
    const answer = f.get(route === '/switch' ? 'on' : 'allow');
    if (!['yes', 'no'].includes(answer)) throw new Error('nothing chosen');
    if (route === '/people') setAllowed(stateDir, f.get('login'), answer === 'yes');
    else if (f.get('app') === null) throw new Error('no app named');
    else setSwitch(stateDir, f.get('app') || null, answer === 'yes');
  } catch (e) {
    return say(400, e.message);
  }
  tailnet.tick();
  return send(303, '', { location: '/' });
}
