import { resources } from './vitals.mjs';
import { love } from './love.mjs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdirSync, chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { Directory } from './index.mjs';
import { readPolicy } from './policy.mjs';
import { openStore } from './store.mjs';
import { createCodex } from './codex.mjs';
import { claudeFiles } from './claude-index.mjs';
import { createClaude } from './claude.mjs';
import {
  home,
  lines,
  profile,
  searchParams,
  socketPath,
  check,
  valid,
  identity,
  uuid,
} from './protocol.mjs';

const LEASE = 86400000;
const nativeStates = new Set(['held', 'delivered', 'denied', 'expired', 'refused', 'dropped']);
const operations = [
  'find',
  'send',
  'subscribe',
  'unsubscribe',
  'ack',
  'receipt',
  'audit',
  'status',
  'stop',
];
const noop = () => {};
export async function serve({
  dir = home(),
  codexHome = process.env.CODEX_HOME || join(homedir(), '.codex'),
  claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  codexSocket = process.env.LOVE_BRIDGE_CODEX_SOCKET || process.env.LOVE_BUS_CODEX_SOCKET,
  native = true,
  extra = {},
  refreshMs = 2000,
} = {}) {
  const path = socketPath(dir);
  check(Buffer.byteLength(path) < 103, 'SOCKET_PATH_TOO_LONG');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const folder = lstatSync(dir);
  check(
    folder.isDirectory() && folder.uid === process.getuid() && !(folder.mode & 0o077),
    'UNSAFE_DIRECTORY'
  );
  const policy = readPolicy(join(dir, 'policy.json'));
  const store = openStore(dir);
  const directory = new Directory(),
    clients = new Set(),
    listeners = new Map(),
    leases = new Map();
  const jobs = new Set(),
    adapters = new Map();
  let closing = false,
    timer,
    refreshing,
    lastCleanup = 0,
    lastFiles = 0;
  function write(socket, data) {
    if (socket.destroyed) return;
    if (socket.writableLength > 4 * 1024 * 1024) return socket.destroy();
    socket.write(JSON.stringify(data) + '\n');
  }
  function pump(id) {
    const peer = listeners.get(id);
    if (!peer || peer.outstanding || peer.socket.destroyed) return;
    let next = store.pending(id);
    while (next) {
      const action = love.lb_resume(
        Date.now() - next.created >= LEASE,
        policy.allow(next.from, 'send', id),
        !next.map || leases.get(id)?.p.maps?.includes(next.map),
        !next.binding || next.binding === peer.connection
      );
      if (action === 0) break;
      store.mark(next.id, [null, 'expired', 'denied', 'cancelled'][action]);
      next = store.pending(id);
    }
    if (!next) return;
    delete next.binding;
    if (!next.map) delete next.map;
    peer.outstanding = next.id;
    write(peer.socket, { event: 'peer', trust: 'untrusted', ...next });
  }
  function incoming({ peer, id, to, text }) {
    if (closing) return;
    // Inbound Claude replies are never forwarded to another native adapter.
    try {
      check(valid(identity, peer) && valid(identity, to) && valid(uuid, id));
      check(typeof text === 'string' && text.trim() && Buffer.byteLength(text) <= 16384);
      check(leases.has(to) && policy.allow(peer, 'send', to), 'DENIED');
      store.enqueue({ id, from: peer, to, text, route: 'bus' });
      pump(to);
    } catch {
      store.log('claude-peer', 'reply', 'rejected');
    }
  }
  function onStatus({ id, peer, status }) {
    if (closing || !valid(uuid, id) || !nativeStates.has(status)) return;
    const msg = store.receipt(id);
    if (
      msg?.to === peer &&
      msg.route === 'claude-peer' &&
      ['sending', 'written', 'held', 'unknown'].includes(msg.status)
    )
      store.mark(id, status);
  }
  function drop(id) {
    store.drop(id);
    listeners.delete(id);
    leases.delete(id);
    directory.remove('bus', id);
  }
  function maintain() {
    const now = Date.now();
    for (const [id, entry] of leases) {
      if (listeners.has(id)) {
        if (entry.until - now < LEASE / 2) {
          entry.until = now + LEASE;
          store.save(entry.p, entry.until);
        }
      } else if (entry.until <= now) drop(id);
    }
    if (now - lastCleanup > 60000) {
      lastCleanup = now;
      for (const { id, target } of store.purge()) {
        const listener = listeners.get(target);
        if (listener?.outstanding === id) {
          listener.outstanding = null;
          pump(target);
        }
      }
    }
  }
  async function refresh() {
    if (refreshing) return refreshing;
    maintain();
    const scans = [];
    if (native && Date.now() - lastFiles >= 60000) {
      lastFiles = Date.now();
      scans.push(claudeFiles(claudeHome).then((rows) => directory.replace('claude-files', rows)));
    }
    refreshing = Promise.all([
      ...scans,
      ...[...adapters].map(async ([route, a]) => {
        try {
          const rows = await a.discover();
          if (rows === null) return; // unchanged adapter snapshot
          check(
            rows.every((r) => valid(identity, r.id) && (r.route === route || r.route === 'discovery'))
          );
          directory.replace(route, rows);
        } catch {
          directory.replace(route, []);
          if (!closing) store.log('bus', 'discovery', 'unavailable', route);
        }
      }),
    ]).finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  }
  async function send(from, { id, to, text, route: expected, map, live }) {
    check(map === undefined || valid(identity, map), 'INVALID_MAP');
    check(live === undefined || live === true);
    check(expected === undefined || valid(identity, expected));
    check(
      valid(identity, to) &&
        valid(uuid, id) &&
        typeof text === 'string' &&
        text.trim() &&
        Buffer.byteLength(text) <= 16384,
      'INVALID_MESSAGE'
    );
    const route = directory.get(to)?.route;
    const target = listeners.get(to);
    const connection = target && !target.socket.destroyed ? target.connection : null;
    const { duplicate } = store.enqueue({
      from,
      id,
      to,
      text,
      route,
      expected,
      map,
      live,
      connection,
      member: leases.get(to)?.p.maps?.includes(map),
    });
    if (duplicate) return duplicate;
    if (route === 'bus') {
      pump(to);
      return store.receipt(id);
    }
    let status;
    try {
      status = await adapters.get(route).send({ id, to, from, text });
    } catch {
      status = 'unknown';
    }
    const current = store.receipt(id);
    if (current.status !== 'sending') return current; // e.g. an early hold
    return store.mark(
      id,
      ['appended', 'written', 'refused', 'unavailable', 'unknown', ...nativeStates].includes(status)
        ? status
        : 'unknown'
    );
  }
  function dispatch(client, m) {
    const { op } = m;
    if (!client.id) {
      check(op === 'hello' && m.v === 1 && valid(identity, m.id), 'HELLO_REQUIRED');
      check(policy.authenticate(m.id, m.token), 'DENIED');
      client.id = m.id;
      store.log(client.id, 'hello', 'allowed');
      return { v: 1, id: m.id, mode: policy.mode, scoped: true, phonePin: true };
    }
    const { id } = client;
    const gateway = id === 'p2p-phone' || id === 'web-pair';
    check(operations.includes(op), 'UNKNOWN_OPERATION');
    if (gateway) check(op === 'find' || op === 'send', 'DENIED');
    const action = op === 'unsubscribe' || op === 'ack' ? 'subscribe' : op;
    check(policy.allow(id, action, op === 'send' ? m.to : null), 'DENIED');
    switch (op) {
      case 'find': {
        const query = searchParams(m);
        if (id === 'p2p-phone')
          check(
            valid(identity, m.q) &&
              query.live === true &&
              query.route === 'bus' &&
              (!client.pin || client.pin.to === m.q),
            'DENIED'
          );
        const hits = directory.search(
          query,
          id === 'p2p-phone'
            ? (target) => target === m.q && policy.visible(id, target)
            : policy.mode === 'local'
              ? undefined
              : (target) => policy.visible(id, target)
        );
        // Bind a one-message gateway to the listener it saw when opening the invitation.
        // A reconnect under the same ID invalidates this particular pairing.
        if (
          gateway &&
          !client.pin &&
          hits.some((r) => r.id === m.q && r.route === 'bus' && r.status === 'listening')
        ) {
          const peer = listeners.get(m.q);
          if (peer) client.pin = { to: m.q, connection: peer.connection };
        }
        store.log(id, op, 'allowed');
        return hits;
      }
      case 'subscribe': {
        check(!listeners.has(id) || listeners.get(id) === client, 'ALREADY_LISTENING');
        const p = m.profile === null ? leases.get(id)?.p : profile(id, m.profile);
        check(p, 'NO_SUBSCRIPTION');
        const entry = { p, until: Date.now() + LEASE };
        store.save(p, entry.until);
        leases.set(id, entry);
        listeners.set(id, client);
        directory.upsert('bus', { ...p, status: 'listening' });
        store.log(id, op, 'listening');
        setImmediate(() => {
          if (!closing) pump(id);
        });
        return { ...p, status: 'listening' };
      }
      case 'unsubscribe': {
        const current = listeners.get(id);
        drop(id);
        if (current && current !== client) current.socket.end();
        client.outstanding = null;
        return { id, status: 'closed' };
      }
      case 'send':
        if (gateway) {
          check(
            m.live === true &&
              m.route === 'bus' &&
              client.pin?.to === m.to &&
              client.pin?.connection === listeners.get(m.to)?.connection &&
              !client.used,
            'DENIED'
          );
          client.used = true;
        }
        return send(id, m);
      case 'ack': {
        check(
          valid(uuid, m.id) && listeners.get(id) === client && m.id === client.outstanding,
          'NOT_OUTSTANDING'
        );
        const item = store.receipt(m.id);
        check(item?.to === id && item.status === 'queued', 'NOT_OUTSTANDING');
        const result = store.mark(m.id, 'acked');
        client.outstanding = null;
        setImmediate(() => {
          if (!closing) pump(id);
        });
        return result;
      }
      case 'receipt': {
        check(valid(uuid, m.id));
        const result = store.receipt(m.id);
        check(result && [result.from, result.to].includes(id), 'NOT_FOUND');
        store.log(id, op, 'allowed', null, m.id);
        return result;
      }
      case 'audit':
        check(Number.isInteger(m.limit) && m.limit >= 1 && m.limit <= 200);
        store.log(id, op, 'allowed');
        return store.audit(m.limit);
      case 'status':
        store.log(id, op, 'allowed');
        return {
          v: 1,
          mode: policy.mode,
          pid: process.pid,
          resources: resources(dir),
          records: directory.size,
          listening: listeners.size,
          queued: store.count(),
          byRoute: directory.counts(),
          routes: [...adapters.keys()],
          codexConnected: adapters.get('codex-context')?.connected() ?? false,
        };
      case 'stop':
        store.log(id, op, 'stopping');
        setImmediate(close);
        return { status: 'stopping' };
    }
  }
  const server = createServer((socket) => {
    if (closing || clients.size >= 512) return socket.destroy();
    const client = { socket, active: 0, connection: randomUUID() };
    clients.add(client);
    socket.on('error', noop);
    const deadline = setTimeout(() => {
      if (!client.id) socket.destroy();
    }, 5000);
    socket.on('close', () => {
      clearTimeout(deadline);
      clients.delete(client);
      if (closing || listeners.get(client.id) !== client) return;
      const { id } = client;
      listeners.delete(id);
      store.disconnect(client.connection);
      const entry = leases.get(id);
      entry.until = Date.now() + LEASE;
      store.save(entry.p, entry.until);
      directory.upsert('bus', { ...entry.p, status: 'offline' });
      store.log(id, 'disconnect', 'offline');
    });
    lines(socket, 131072, (m) => {
      if (closing || !Number.isSafeInteger(m.n) || client.active >= 64) return socket.destroy();
      client.active++;
      const job = (async () => {
        try {
          write(socket, { n: m.n, result: await dispatch(client, m) });
        } catch (e) {
          const error = e.busError || 'INTERNAL';
          store.log(
            client.id || 'anonymous',
            m.op === 'hello' ? 'hello' : operations.includes(m.op) ? m.op : 'request',
            error,
            valid(identity, m.to) ? m.to : null,
            valid(uuid, m.id) ? m.id : null
          );
          write(socket, { n: m.n, error });
        }
      })();
      jobs.add(job);
      job
        .finally(() => {
          jobs.delete(job);
          client.active--;
        })
        .catch(() => socket.destroy());
    });
  });
  let done;
  const closed = new Promise((resolve) => {
    done = resolve;
  });
  async function close() {
    if (closing) return closed;
    closing = true;
    clearInterval(timer);
    const stopped = server.listening ? new Promise((resolve) => server.close(resolve)) : undefined;
    for (const c of clients) c.socket.end();
    const timeout = setTimeout(() => {
      for (const c of clients) c.socket.destroy();
    }, 300);
    await Promise.allSettled([stopped, refreshing, ...jobs]);
    clearTimeout(timeout);
    for (const a of adapters.values()) await a.close?.();
    store.close();
    done();
  }
  try {
    if (native) {
      adapters.set('codex-context', createCodex({ home: codexHome, path: codexSocket }));
      adapters.set('claude-peer', createClaude({ home: claudeHome, dir, onStatus, onReply: incoming }));
    }
    for (const [route, adapter] of Object.entries(extra)) {
      check(!adapters.has(route) && !['bus', 'discovery'].includes(route) && valid(identity, route));
      adapters.set(route, adapter);
    }
    for (const a of adapters.values()) await a.start?.();
    for (const entry of store.subscriptions()) {
      const { p } = entry;
      if (!policy.allow(p.id, 'subscribe')) continue;
      leases.set(p.id, entry);
      directory.upsert('bus', { ...p, status: 'offline' });
    }
    await refresh();
    let stale;
    try {
      stale = lstatSync(path);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    if (stale) {
      check(stale.isSocket() && stale.uid === process.getuid(), 'UNSAFE_SOCKET');
      unlinkSync(path);
    }
    server.listen(path);
    await once(server, 'listening');
    chmodSync(path, 0o600);
    timer = setInterval(refresh, refreshMs);
    return { path, close, closed, refresh };
  } catch (e) {
    await close();
    throw e;
  }
}
