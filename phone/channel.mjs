import WebSocket from 'ws';
import { identity, listen } from '@fire17/p2p';
import { decodeKey } from '@fire17/p2p/key';
import { createEndpoint, createWssRendezvous } from '@fire17/p2p/transport-wss';
import { connect, messageId } from '../src/client.mjs';
import { check, valid, identity as pattern } from '../src/protocol.mjs';
import { love } from '../src/love.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { serve } from '../src/server.mjs';

// A broker can stop answering during TLS or the closing handshake. Bound both.
// The P2P endpoint owns these sockets exclusively and closes after the last ACK.
class RelaySocket extends WebSocket {
  constructor(url, protocol) {
    super(url, protocol, { handshakeTimeout: 7000, maxPayload: 64 * 1024, perMessageDeflate: false });
    this.on('error', () => {}); // the transport clears onerror during cancellation
  }
  close(...args) {
    if (this.readyState === WebSocket.CLOSED) return;
    const timer = setTimeout(() => this.terminate(), 500);
    timer.unref();
    this.once('close', () => clearTimeout(timer));
    super.close(...args);
  }
}

export async function openLink() {
  const id = await identity();
  const endpoint = createEndpoint({
    WebSocket: RelaySocket,
    S: id.S,
    maxAccepted: 8,
    acceptRate: 2,
    acceptBurst: 4,
  });
  try {
    // Restrict the receiver to the upstream WSS adapter. No LAN broadcast or UDP listener.
    const node = await listen(id, { endpoint, deps: createWssRendezvous() });
    return { node, key: id.S };
  } catch (error) {
    endpoint.close();
    throw error;
  }
}

async function isolated() {
  const dir = mkdtempSync('/tmp/lb-ping-');
  let server, agent;
  async function close() {
    agent?.close();
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  }
  try {
    server = await serve({ dir, native: false });
    agent = await connect({ dir, id: 'test:ping', token: '' });
    await agent.subscribe({ name: 'Isolated loopback' });
    return { dir, agent, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export const checkKey = (key) => {
  check(valid(/^[0-9A-HJKMNP-TV-Z]{26}$/, key), 'BAD_PHONE_KEY');
  try {
    decodeKey(key);
  } catch {
    check(false, 'BAD_PHONE_KEY');
  }
};

// A probe has no route to the owner's daemon. Live mode admits one canonical
// upstream peer and requires a local decision on one immutable message.
export async function openPhone({
  probe = false,
  webPairV02 = false,
  to,
  peerKey,
  ttl = 240,
  dir,
  token,
  approve,
  notify = () => {},
  link = openLink,
} = {}) {
  check(Number.isInteger(ttl) && ttl >= 1 && ttl <= (probe ? 1800 : 300), 'INVALID_TTL');
  if (probe) check(!webPairV02 && !to && !peerKey && !approve, 'INVALID_PROBE');
  else {
    check(
      valid(pattern, to) && to !== 'p2p-phone' && to !== 'web-pair' && typeof approve === 'function',
      'EXACT_TARGET_REQUIRED'
    );
    checkKey(peerKey);
  }
  const test = probe ? await isolated() : null;
  if (test) {
    dir = test.dir;
    to = test.agent.id;
    token = '';
  }
  let local,
    transport,
    deadline,
    done,
    busy = false,
    committing = false,
    ended = false;
  const dismissed = new AbortController();
  const closed = new Promise((resolve) => {
    done = resolve;
  });
  async function finish(status, details = {}) {
    if (ended) return;
    ended = true;
    clearTimeout(deadline);
    dismissed.abort();
    transport?.node.close();
    local?.close();
    await test?.close();
    done({ status, ...details });
  }
  async function active() {
    const found = await local.find(to, { route: 'bus', live: true, limit: 1 });
    return found.some((r) => r.id === to && r.route === 'bus' && r.status === 'listening');
  }
  try {
    local = await connect({
      dir,
      id: webPairV02 ? 'web-pair' : 'p2p-phone',
      token: webPairV02 ? '' : token,
      webPairV02,
    });
    check(await active(), 'NO_LIVE_LISTENER');
    transport = await link();
  } catch (error) {
    await finish('unavailable');
    throw error;
  }
  const expiresAt = Date.now() + ttl * 1000;
  const expired = () => Date.now() >= expiresAt;
  deadline = setTimeout(() => {
    if (!committing) void finish('expired');
  }, ttl * 1000);
  async function reply(peer, text) {
    let timer;
    try {
      return await Promise.race([
        peer.send(text).then(
          () => true,
          () => false
        ),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), 4500);
        }),
      ]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
  async function receive(peer, bytes) {
    if (ended || busy || expired() || !peer.connected || (!probe && peer.key !== peerKey)) return;
    if (!bytes.length || bytes.length > 1024) return;
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return;
    }
    if (!text.trim() || /[\p{Cf}\p{Zl}\p{Zp}\x00-\x09\x0b-\x1f\x7f-\x9f]/u.test(text)) return;
    if (probe && text.trim().toLowerCase() !== 'ping') return;
    busy = true;
    const staged = Object.freeze({ key: peer.key, text: probe ? 'PING' : text, to });
    const approved = probe || (await approve(staged, dismissed.signal));
    if (ended) return;
    const live = await active();
    if (ended) return;
    const allowed = love.lb_pair(
      approved === true,
      expired(),
      ended,
      live,
      peer.connected && (probe || peer.key === peerKey) && staged.key === peer.key
    );
    if (allowed !== 2) {
      await reply(peer, 'Not delivered');
      return finish(!approved ? 'declined' : expired() ? 'expired' : 'unavailable');
    }
    committing = true;
    clearTimeout(deadline);
    const id = messageId(),
      start = performance.now();
    let result;
    try {
      result = await local.send(to, staged.text, id, 'bus', true);
    } catch (err) {
      const status = ['DENIED', 'NO_LIVE_LISTENER', 'ROUTE_CHANGED', 'INBOX_FULL'].includes(err.code)
        ? 'unavailable'
        : 'unknown';
      await reply(peer, status === 'unknown' ? 'Delivery uncertain' : 'Unavailable');
      return finish(status, { id });
    }
    check(
      result.id === id &&
        result.route === 'bus' &&
        result.to === to &&
        ['queued', 'acked'].includes(result.status)
    );
    if (test) {
      const event = await test.agent.next(1500);
      check(event?.id === id && event.text === 'PING' && event.from === 'p2p-phone');
      check((await test.agent.ack(id)).status === 'acked');
    }
    const localMs = performance.now() - start;
    const replied = await reply(
      peer,
      test
        ? 'PONG · Love Bridge · ACK'
        : result.status === 'acked'
          ? 'Acknowledged'
          : 'Queued for local listener'
    );
    return finish(test ? 'acked' : result.status, { id, localMs, replied });
  }
  transport.node.on('peer', (peer) => {
    if (!probe && peer.key !== peerKey) {
      peer.close();
      return;
    }
    if (!ended) notify('connected');
  });
  transport.node.on('message', (p, m) => {
    receive(p, m).catch(() => finish(committing ? 'unknown' : 'unavailable'));
  });
  return {
    url: 'https://p2p.akeyo.io/app/#' + transport.key,
    expiresAt,
    closed,
    cancel: () => {
      if (!committing) return finish('cancelled');
    },
  };
}
