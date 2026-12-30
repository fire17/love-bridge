import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { parseArgs } from 'node:util';
import { love } from './love.mjs';
import { connect } from './client.mjs';
import { check, home, identity, plain, valid } from './protocol.mjs';

const secret = () => randomBytes(32).toString('base64url');
const matches = (value, key) => key && typeof value === 'string' &&
  Buffer.byteLength(value) === key.length && timingSafeEqual(Buffer.from(value), Buffer.from(key));
const forbidden = /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\x00-\x09\x0b-\x1f\x7f-\x9f]/u;
const accepted = /^[\p{L}\p{N}\p{M} ._@()-]{1,48}$/u;

function validate(input) {
  const { sender, text, fingerprint } = input;
  check(Object.keys(input).length === 3 && valid(accepted, sender) && sender === sender.trim() &&
    valid(/^[0-9A-F]{64}$/, fingerprint) && typeof text === 'string' && text.trim() &&
    !forbidden.test(text) && Buffer.byteLength(text) <= 4096, 'BAD_MESSAGE');
}

async function body(req) {
  check(req.headers['content-type'] === 'application/json' &&
    !req.headers['transfer-encoding'] && Number(req.headers['content-length']) <= 16384);
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    check(size <= 16384);
    chunks.push(chunk);
  }
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  check(plain(value));
  return value;
}

function assets() {
  const read = name => readFileSync(new URL('../docs/' + name, import.meta.url), 'utf8');
  return new Map([
    ['/', ['text/html', read('connect.html').replace('data-side="sender"', 'data-side="receiver"')]],
    ['/pair.css', ['text/css', read('pair.css')]],
    ['/pair.js', ['text/javascript', read('pair.js')]]
  ]);
}

const security = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), display-capture=()',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  Connection: 'close'
};

// No IPC socket or credential reaches either browser. Only the local browser
// knows the one-time capability. Approval can refer only to the staged body.
export async function openPair({ to, ttl = 180, dir = home(), token } = {}) {
  check(valid(identity, to) && to !== 'web-pair', 'EXACT_TARGET_REQUIRED');
  check(Number.isInteger(ttl) && ttl > 0 && ttl <= 300, 'TTL_MUST_BE_1_TO_300_SECONDS');
  const files = assets();
  const bus = await connect({ dir, id: 'web-pair', token });
  async function active() {
    const found = await bus.find(to, { route: 'bus', live: true, limit: 100 });
    return found.find(r => r.id === to && r.route === 'bus' && r.status === 'listening');
  }
  try { check(await active(), 'NO_LIVE_LISTENER'); } catch (error) { bus.close(); throw error; }

  let host, first = secret(), session, pending, timer, done, committing = false;
  const closed = new Promise(resolve => { done = resolve; });
  const expiresAt = Date.now() + ttl * 1000;
  const expired = () => Date.now() >= expiresAt;
  const server = createServer({
    requestTimeout: 5000, headersTimeout: 4000, maxHeaderSize: 8192,
    connectionsCheckingInterval: 1000, requireHostHeader: true
  }, (req, res) => {
    function reply(code, data, type = 'application/json') {
      res.writeHead(code, { ...security, 'Content-Type': type + '; charset=utf-8' });
      res.end(type === 'application/json' ? JSON.stringify(data) : data);
    }
    async function handle() {
      const path = req.url;
      const allowed = key => req.headersDistinct[key]?.length === 1;
      if (!allowed('host') || req.headers.host !== host || req.socket.remoteAddress !== '127.0.0.1' ||
          (req.headers.origin && req.headers.origin !== 'http://' + host))
        return reply(403, {});
      if (req.method === 'GET' && files.has(path)) {
        const [type, value] = files.get(path);
        return reply(200, value, type);
      }
      if (req.method !== 'POST' || !allowed('origin') || req.headers.origin !== 'http://' + host ||
          !allowed('sec-fetch-site') || req.headers['sec-fetch-site'] !== 'same-origin' ||
          !allowed('authorization') || !allowed('content-type'))
        return reply(403, {});
      const input = await body(req);
      const key = path === '/claim' ? first : session;
      if (!key || !matches(req.headers.authorization, 'Bearer ' + key)) return reply(403, {});
      if (!done || committing || expired()) return reply(410, {});
      if (path === '/claim' && !Object.keys(input).length) {
        first = null;
        session = secret();
        return reply(200, { to, expiresAt, session });
      }
      if (path === '/cancel' && !Object.keys(input).length) {
        reply(200, { status: 'cancelled' });
        return finish({ status: 'cancelled' });
      }
      if (path === '/preview' && !pending) {
        validate(input);
        pending = Object.freeze({ ...input, ticket: secret() });
        return reply(200, pending);
      }
      if (path !== '/approve' || !pending || Object.keys(input).length !== 3 || input.approved !== true ||
          !matches(input.ticket, pending.ticket) || input.fingerprint !== pending.fingerprint) return reply(409, {});

      // Lock before the first await. No retry, retarget, or replacement text.
      committing = true;
      const staged = pending;
      let status = 'unavailable', id;
      try {
        const target = await active();
        const approved = input.approved === true && matches(input.ticket, staged.ticket);
        const consumed = !done || pending !== staged || res.destroyed;
        const live = target?.status === 'listening';
        const same = target?.id === to && target?.route === 'bus' && staged.fingerprint === input.fingerprint;
        check(love.lb_pair(approved, expired(), consumed, live, same) === 2, 'PAIR_DENIED');
        pending = null;
        clearTimeout(timer);
        id = randomUUID();
        status = 'unknown';
        // Server requires an active subscriber in the same dispatch as enqueue.
        const receipt = await bus.send(to, staged.text, id, 'bus', true);
        if (receipt.id === id && receipt.to === to && receipt.route === 'bus' &&
            ['queued', 'acked'].includes(receipt.status)) status = receipt.status;
      } catch (error) {
        if (['NO_LIVE_LISTENER','ROUTE_CHANGED','DENIED','INBOX_FULL'].includes(error.code)) status = 'unavailable';
      }
      if (done) {
        reply(200, { status });
        finish({ status, id });
      }
    }
    handle().catch(() => { if (!res.headersSent && !res.destroyed) reply(400, {}); });
  });
  server.maxConnections = 12;
  server.setTimeout(12000, socket => socket.destroy());
  function finish(result) {
    if (!done) return;
    const resolve = done;
    first = session = pending = done = null;
    clearTimeout(timer);
    bus.close();
    server.close();
    const drain = setTimeout(() => server.closeAllConnections(), 300);
    drain.unref();
    resolve(result);
  }
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    host = '127.0.0.1:' + server.address().port;
    timer = setTimeout(() => finish({ status: 'expired' }), Math.max(0, expiresAt - Date.now()));
  } catch (error) { bus.close(); throw error; }
  return { url: 'http://' + host + '/#' + first, expiresAt, closed,
    close: () => { if (!committing) finish({ status: 'cancelled' }); } };
}

export async function runPair(args) {
  const { values } = parseArgs({ args, options: {
    to: { type: 'string' }, ttl: { type: 'string' }, json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' }
  } });
  if (values.help) return console.log('love-bridge pair --to EXACT-ID [--ttl 180] [--json]\nOpen the private URL locally. Only share the invitation from the page.');
  const pair = await openPair({ to: values.to, ttl: Number(values.ttl ?? 180) });
  process.once('SIGINT', pair.close);
  process.once('SIGTERM', pair.close);
  if (values.json) console.log(JSON.stringify({ url: pair.url, expiresAt: pair.expiresAt }));
  else console.log('Open this private link on the receiving computer. Do not share it.\n' + pair.url +
    '\nShare only the invitation inside the page. Press Control-C to cancel.');
  const result = await pair.closed;
  process.off('SIGINT', pair.close);
  process.off('SIGTERM', pair.close);
  console.log(JSON.stringify(result));
}
