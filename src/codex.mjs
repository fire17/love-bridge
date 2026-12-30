import WebSocket from 'ws';
import { connect } from 'node:net';
import { statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { once } from 'node:events';
import { readCodex } from './index.mjs';
import { uuid, valid } from './protocol.mjs';

// Only the existing app-server Unix socket. Never start, resume or steer a turn.
export class CodexRPC {
  pending = new Map();
  seq = 0;
  async open(path) {
    const info = statSync(path);
    if (!info.isSocket() || info.uid !== process.getuid() || info.mode & 0o077)
      throw Error('UNSAFE_CODEX_SOCKET');
    const ws = (this.ws = new WebSocket('ws://localhost/', {
      createConnection: () => connect({ path }),
      handshakeTimeout: 1500,
      maxPayload: 4 * 1024 * 1024,
      perMessageDeflate: false,
    }));
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      for (const p of this.pending.values()) p.reject(Error('DISCONNECTED'));
    });
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return ws.terminate();
      }
      if (!msg || msg.method) return;
      const p = this.pending.get(msg.id);
      if (msg.error) p?.reject(Object.assign(Error('REJECTED'), { rpc: msg.error.code }));
      else if (Object.hasOwn(msg, 'result')) p?.resolve(msg.result);
    });
    await once(ws, 'open');
    await this.call('initialize', {
      clientInfo: { name: 'love_bridge', title: 'Love Bridge', version: '0.1.0' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    ws.send(JSON.stringify({ method: 'initialized', params: {} }));
    return this;
  }
  call(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(Error('TIMEOUT'));
        this.close();
      }, 3000);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timeout);
          this.pending.delete(id);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timeout);
          this.pending.delete(id);
          reject(error);
        },
      });
      if (this.ws?.readyState !== WebSocket.OPEN)
        return this.pending.get(id).reject(Error('DISCONNECTED'));
      this.ws.send(JSON.stringify({ id, method, params }), (err) => {
        if (err) this.pending.get(id)?.reject(err);
      });
    });
  }
  close() {
    this.ws?.terminate();
  }
}

function signature(home) {
  try {
    return readdirSync(home)
      .filter((f) => /^(state(_\d+)?\.sqlite(-wal)?|session_index\.jsonl)$/.test(f))
      .sort()
      .map((f) => {
        const s = statSync(join(home, f));
        return [f, s.size, s.mtimeMs].join('/');
      })
      .join('|');
  } catch {
    return '';
  }
}
export function createCodex({
  home,
  path = join(home, 'app-server-control', 'app-server-control.sock'),
}) {
  let rpc,
    stamp,
    lastRead = 0,
    closed = false;
  const records = new Map();
  let loaded = new Set();
  async function discover() {
    const previous = loaded;
    let changed = false;
    const key = signature(home);
    if (stamp !== key && Date.now() - lastRead >= 3000) {
      lastRead = Date.now();
      const rows = readCodex(home);
      changed = true;
      stamp = rows.length ? key : undefined;
      records.clear();
      for (const row of rows) records.set(row.id, row);
    }
    try {
      if (closed) return [];
      if (rpc?.ws?.readyState !== WebSocket.OPEN) {
        rpc = new CodexRPC();
        await rpc.open(path);
      }
      const ids = new Set();
      let cursor;
      do {
        const page = await rpc.call('thread/loaded/list', { limit: 500, cursor });
        for (const id of page.data) if (valid(uuid, id)) ids.add('codex:' + id);
        cursor = page.nextCursor;
      } while (cursor && ids.size < 10000);
      loaded = ids;
    } catch {
      rpc?.close();
      loaded = new Set();
    }
    if (!changed && previous.size === loaded.size && [...loaded].every((id) => previous.has(id)))
      return null;
    const result = new Map(records);
    for (const id of loaded) {
      const row = result.get(id);
      if (row?.subagent) continue;
      result.set(id, {
        id,
        harness: 'codex',
        name: id,
        updatedAt: 0,
        ...row,
        status: 'loaded',
        route: 'codex-context',
      });
    }
    return [...result.values()];
  }
  return {
    discover,
    async send({ id, to, from, text }) {
      if (!loaded.has(to) || records.get(to)?.subagent || rpc?.ws?.readyState !== WebSocket.OPEN)
        return 'unavailable';
      const threadId = to.slice('codex:'.length);
      // Explicit outside author. Never impersonate a member of a native agent tree.
      const item = {
        type: 'agent_message',
        author: 'love-bridge:' + from,
        recipient: threadId,
        content: [
          {
            type: 'input_text',
            text: JSON.stringify({ kind: 'peer', trust: 'untrusted', id, from, text }),
          },
        ],
      };
      try {
        await rpc.call('thread/inject_items', { threadId, items: [item] });
        return 'appended';
      } catch (e) {
        return e.rpc != null ? 'refused' : 'unknown';
      }
    },
    connected: () => rpc?.ws?.readyState === WebSocket.OPEN,
    close() {
      closed = true;
      rpc?.close();
    },
  };
}
