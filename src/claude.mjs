import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  chmodSync,
} from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { check, identity, lines, uuid, valid } from './protocol.mjs';

const privateUID = process.getuid?.();
const safeName = (value) =>
  typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}"<>]/gu, '').trim() : '';
const isPrivate = (s) => s.uid === privateUID && !(s.mode & 0o077);
const unavailable = 'CLAUDE_PEER_UNAVAILABLE';
const receiptStates = new Set(['held', 'delivered', 'denied', 'expired', 'refused', 'dropped']);
const maxFrame = 1 << 20;
const lifetime = 30 * 60_000;

function privateDirectory(path) {
  const stat = lstatSync(path);
  check(stat.isDirectory() && isPrivate(stat), unavailable);
}

function record(path, secret = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const s = fstatSync(fd);
    check(
      s.isFile() &&
        s.nlink === 1 &&
        s.uid === privateUID &&
        !(s.mode & (secret ? 0o077 : 0o022)) &&
        s.size <= (secret ? 4096 : 262144),
      unavailable
    );
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

// Node lacks a stable SO_PEERCRED / LOCAL_PEERPID binding. The OS helper sees
// only a duplicate of this connected descriptor. No command shell or wire data.
function verifyPeer(socket, pid) {
  const credentials =
    process.platform === 'darwin'
      ? 'unpack("i",getsockopt($s,0,2)),":",(unpack("II",getsockopt($s,0,1)))[1]'
      : 'join(":",unpack("iI",getsockopt($s,1,17)))';
  const code = 'open(my $s,"<&=3") or exit 1; print ' + credentials + ';';
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/perl', ['-e', code], {
      env: {},
      stdio: ['ignore', 'pipe', 'ignore', socket],
      timeout: 1500,
    });
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.on('error', reject);
    child.on('close', (rc) =>
      rc === 0 && output === pid + ':' + privateUID
        ? resolve()
        : reject(new Error('CLAUDE_PID_UNVERIFIED'))
    );
  });
}

function envelope(address, sender, body) {
  const name = ('love-bridge/' + sender).slice(0, 64);
  const escaped = body.replace(/<(?=\/?cross-session-message)/gi, '<\\');
  return `<cross-session-message from="${address}" from-name="${name}" from-mode="prompting">\n${escaped}\n</cross-session-message>`;
}

const peerEnvelope =
  /^<cross-session-message from="([^"]+)"(?: from-session="([\w-]+)")?(?: [a-z-]+="[^"<>\n]*")*>\n([\s\S]*?)\n<\/cross-session-message>$/;

export function createClaude({
  home = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  socketDir,
  onStatus = () => {},
  onReply = () => {},
} = {}) {
  const registry = join(home, 'sessions');
  const roots = new Set(
    socketDir
      ? [resolve(socketDir)]
      : [
          '/tmp',
          '/private/tmp',
          '/run/user/' + privateUID,
          process.env.XDG_RUNTIME_DIR,
          process.env.CLAUDE_CODE_TMPDIR,
        ]
          .filter(Boolean)
          .flatMap((p) => [resolve(p, 'cc-socks'), resolve(p, 'cc-socks-' + privateUID)])
  );
  // One return address per (session, bus sender), never a global last-sender pointer.
  const routes = new Map();
  const clients = new Set();
  let closed = false;

  function peers() {
    const rows = new Map();
    if (closed || !['darwin', 'linux'].includes(process.platform)) return rows;
    let names;
    try {
      privateDirectory(registry);
      names = readdirSync(registry);
    } catch {
      return rows;
    }
    for (const file of names) {
      if (!/^[1-9]\d{0,9}\.json$/.test(file)) continue;
      try {
        const pid = parseInt(file, 10);
        const r = record(join(registry, file));
        // In particular, never route a PeerBridge stub back through a Codex user turn.
        if (
          r.pid !== pid ||
          r.peerProtocol !== 1 ||
          r.codexThreadId ||
          r.harness ||
          r.spare ||
          r.parkedJobId ||
          !valid(uuid, r.sessionId) ||
          !['cli', 'sdk-cli', 'sdk-ts', 'sdk-py', 'claude-desktop', 'claude-vscode'].includes(
            r.entrypoint
          ) ||
          !valid(/^2\.\d+\.\d+/, r.version)
        )
          continue;
        const path = r.messagingSocketPath;
        const parent = dirname(path);
        if (
          !roots.has(parent) ||
          path !== resolve(path) ||
          Buffer.byteLength(path) > 103 ||
          !new RegExp('^' + pid + '(-[a-f0-9]{8})?\\.sock$').test(basename(path))
        )
          continue;
        privateDirectory(parent);
        const stat = lstatSync(path, { bigint: true });
        if (!stat.isSocket() || stat.uid !== BigInt(privateUID) || stat.mode & 0o077n) continue;
        process.kill(pid, 0);
        const hash = createHash('sha256').update(path).digest('hex');
        const key = join(registry, pid + '.' + hash + '.key');
        const ks = lstatSync(key);
        if (!ks.isFile() || !isPrivate(ks) || ks.nlink !== 1) continue;
        const id = 'claude:' + r.sessionId;
        const name = safeName(r.name).slice(0, 96) || 'claude-' + pid;
        const info = {
          id,
          harness: 'claude-code',
          route: 'claude-peer',
          name,
          project: safeName(r.cwd).slice(0, 512),
          topic: safeName(r.detail || r.topic).slice(0, 180),
          status: ['busy', 'idle', 'waiting', 'shell'].includes(r.status) ? r.status : 'unknown',
          updatedAt: Number.isSafeInteger(r.updatedAt) ? r.updatedAt : 0,
        };
        const stamp = [id, path, stat.dev, stat.ino, stat.ctimeNs, r.procStart, r.startedAt].join('/');
        rows.set(id, rows.has(id) ? null : { info, pid, path, key, stamp, r });
      } catch {
        /* A half-written, private, or dead registry entry is not routable. */
      }
    }
    return rows;
  }

  function handle(route, frame) {
    const { peer, from, pending, seen } = route;
    if (
      closed ||
      routes.get(route.key) !== route ||
      frame.msgV !== 1 ||
      !valid(uuid, frame.msg_id) ||
      frame.from !== 'uds:' + peer.path
    )
      return;
    if (frame.type === 'control' && frame.action === 'peer_message_status') {
      const id = frame.orig_msg_id;
      const status =
        frame.status === 'expired' && frame.status_detail === 'refused' ? 'refused' : frame.status;
      if (!receiptStates.has(status) || !pending.has(id) || pending.get(id) === status) return;
      if (status === 'held') pending.set(id, status);
      else pending.delete(id);
      return onStatus({ id, peer: peer.info.id, status });
    }
    if (
      frame.type !== 'user' ||
      frame.message?.role !== 'user' ||
      typeof frame.message.content !== 'string' ||
      seen.has(frame.msg_id)
    )
      return;
    const match = peerEnvelope.exec(frame.message.content);
    if (
      !match ||
      match[1] !== frame.from ||
      (match[2] && match[2] !== peer.r.sessionId) ||
      /<\/?cross-session-message/i.test(match[3]) ||
      !match[3].trim()
    )
      return;
    seen.add(frame.msg_id);
    if (seen.size > 1000) seen.delete(seen.values().next().value);
    return onReply({ id: frame.msg_id, peer: peer.info.id, to: from, text: match[3] });
  }

  function track(socket) {
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    socket.on('error', () => socket.destroy());
    socket.setTimeout(3000, () => socket.destroy());
  }

  async function receive(route, socket) {
    if (closed || clients.size >= 32) return socket.destroy();
    track(socket);
    try {
      await verifyPeer(socket, route.peer.pid);
      check(peers().get(route.peer.info.id)?.stamp === route.peer.stamp, unavailable);
      lines(socket, maxFrame, (frame) => {
        Promise.resolve(handle(route, frame)).catch(() => socket.destroy());
      });
      socket.resume();
    } catch {
      socket.destroy();
    }
  }

  function remove(route) {
    clearTimeout(route.timer);
    routes.delete(route.key);
    route.server.close();
  }

  async function returnPath(peer, from) {
    const key = JSON.stringify([peer.stamp, from]);
    let route = routes.get(key);
    if (!route) {
      check(routes.size < 128, 'CLAUDE_RETURN_LIMIT');
      const path = join(
        dirname(peer.path),
        process.pid + '-' + randomBytes(4).toString('hex') + '.sock'
      );
      check(Buffer.byteLength(path) <= 103 && /^[A-Za-z0-9%:_/.\-]+$/.test(path), unavailable);
      const server = createServer({ pauseOnConnect: true }, (sock) => receive(route, sock));
      server.maxConnections = 8;
      route = { key, peer, from, path, server, pending: new Map(), seen: new Set() };
      routes.set(key, route);
      route.ready = once(server, 'listening').then(() => chmodSync(path, 0o600));
      server.listen(path);
      server.on('error', () => {
        if (server.listening) remove(route);
      });
    }
    try {
      await route.ready;
    } catch (e) {
      remove(route);
      throw e;
    }
    check(!closed, unavailable);
    clearTimeout(route.timer);
    route.timer = setTimeout(() => remove(route), lifetime).unref();
    return route;
  }

  async function send({ id, to, from, text }) {
    check(valid(uuid, id) && valid(identity, from) && typeof text === 'string' && text.trim());
    let socket,
      route,
      writing = false;
    try {
      const peer = peers().get(to);
      check(peer, unavailable);
      route = await returnPath(peer, from);
      const address = 'uds:' + route.path;
      // This is Claude's native SendMessage frame. 'user' belongs to its socket
      // protocol and is never submitted as a prompt or via a turn-start API.
      const frame = {
        msgV: 1,
        msg_id: id,
        type: 'user',
        priority: 'next',
        from: address,
        message: { role: 'user', content: envelope(address, from, text) },
      };
      check(clients.size < 32, unavailable);
      socket = createConnection(peer.path);
      track(socket);
      await Promise.race([
        once(socket, 'connect'),
        once(socket, 'close').then(() => check(false, unavailable)),
      ]);
      await verifyPeer(socket, peer.pid);
      check(peers().get(to)?.stamp === peer.stamp, unavailable);
      const k = record(peer.key, true);
      check(
        valid(/^[a-f0-9]{32}$/, k.peerToken) &&
          k.procStart === peer.r.procStart &&
          k.pidDomain === peer.r.pidDomain,
        unavailable
      );
      const wire =
        JSON.stringify({ type: 'auth', token: k.peerToken }) + '\n' + JSON.stringify(frame) + '\n';
      check(Buffer.byteLength(wire) <= maxFrame, 'MESSAGE_TOO_LARGE');
      route.pending.set(id, 'sending');
      if (route.pending.size > 1000) route.pending.delete(route.pending.keys().next().value);
      writing = true;
      await new Promise((resolve, reject) => {
        socket.once('close', () => reject(new Error(unavailable)));
        socket.end(wire, (err) => (err ? reject(err) : resolve()));
      });
      return 'written';
    } catch {
      // A failed write may still have reached Claude. Never replay it automatically.
      return writing ? 'unknown' : 'unavailable';
    } finally {
      socket?.destroy();
    }
  }

  return {
    async start() {
      closed = false;
    },
    discover: () =>
      Array.from(peers().values())
        .filter(Boolean)
        .map((p) => p.info),
    send,
    close() {
      closed = true;
      for (const route of routes.values()) remove(route);
      for (const socket of clients) socket.destroy();
    },
  };
}
