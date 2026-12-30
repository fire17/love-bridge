import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { serve } from '../src/server.mjs';
import { connect } from '../src/client.mjs';
import { CodexRPC } from '../src/codex.mjs';

function fixture(t) {
  const dir = mkdtempSync('/tmp/love-cx-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'cx');
  const start = async () => {
    const s = await serve({ dir, codexSocket: path, codexHome: dir, claudeHome: dir });
    const app = await connect({ id: 'app:demo', dir });
    return {
      s,
      app,
      close: async () => {
        app.close();
        await s.close();
      },
    };
  };
  return { dir, path, start };
}

test('only loaded peer items, refused or uncertain writes never fall back or retry', async (t) => {
  const { dir, path, start } = fixture(t);
  const server = createServer(),
    wss = new WebSocketServer({ server });
  const live = randomUUID(),
    offline = randomUUID(),
    child = randomUUID(),
    calls = [];
  writeFileSync(
    join(dir, 'session_index.jsonl'),
    [live, offline, child]
      .map((id) =>
        JSON.stringify({
          id,
          thread_name: 'test',
          source: id === child ? 'subAgent' : 'cli',
        })
      )
      .join('\n')
  );
  wss.on('connection', (socket) =>
    socket.on('message', (buf) => {
      const { method, params, id } = JSON.parse(buf.toString());
      calls.push({ method, params });
      const reply = (result) => socket.send(JSON.stringify({ id, result }));
      if (method === 'initialize') return reply({});
      if (method === 'initialized') return;
      if (method === 'thread/loaded/list') return reply({ data: [live, child] });
      assert.equal(method, 'thread/inject_items');
      const [item] = params.items;
      assert.equal(item.type, 'agent_message');
      assert.equal(item.author, 'love-bridge:app:demo');
      assert.equal(item.recipient, live);
      assert.equal(params.threadId, live);
      assert.equal(item.content[0].type, 'input_text');
      const msg = JSON.parse(item.content[0].text);
      assert.equal(msg.trust, 'untrusted');
      if (msg.text === 'refuse') return socket.send(JSON.stringify({ id, error: { code: -32600 } }));
      if (msg.text === 'disconnect') return socket.terminate();
      reply({});
    })
  );
  server.listen(path);
  await once(server, 'listening');
  chmodSync(path, 0o600);
  const { app, close } = await start();
  try {
    const target = 'codex:' + live;
    for (const id of [offline, child])
      await assert.rejects(app.send('codex:' + id, 'test'), /NO_PEER_ROUTE/);
    assert.equal((await app.send(target, 'ok')).status, 'appended');
    assert.equal((await app.send(target, 'refuse')).status, 'refused');
    const key = randomUUID();
    assert.equal((await app.send(target, 'disconnect', key)).status, 'unknown');
    assert.equal((await app.send(target, 'disconnect', key)).status, 'unknown');
    assert.equal(calls.filter((c) => c.method === 'thread/inject_items').length, 3);
  } finally {
    await close();
    wss.close();
    server.close();
  }
});

if (process.env.LOVE_BRIDGE_TEST_CODEX === '1') {
  const desktop = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
  for (const exe of ['codex', ...(existsSync(desktop) ? [desktop] : [])]) {
    test('isolated installed Codex UDS and owner raw event · ' + exe, { timeout: 20000 }, async (t) => {
      const { dir, path, start } = fixture(t);
      const offline = 'http://127.0.0.1:1';
      const child = spawn(exe, ['app-server', '--listen', 'unix://' + path], {
        cwd: dir,
        stdio: ['pipe', 'ignore', 'ignore'],
        env: {
          HOME: dir,
          CODEX_HOME: dir,
          XDG_CONFIG_HOME: dir,
          PATH: process.env.PATH,
          CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: '1',
          HTTP_PROXY: offline,
          HTTPS_PROXY: offline,
          ALL_PROXY: offline,
          OPENAI_BASE_URL: offline,
        },
      });
      const owner = new CodexRPC();
      let bus;
      try {
        for (let i = 0; i < 250 && !existsSync(path); i++) await delay(20);
        await owner.open(path);
        const { thread } = await owner.call('thread/start', {
          cwd: dir,
          experimentalRawEvents: true,
          sandbox: 'read-only',
          environments: [],
          ephemeral: false,
        });
        const raw = [];
        owner.ws.on('message', (buf) => {
          const m = JSON.parse(buf.toString());
          if (m.method === 'rawResponseItem/completed') raw.push(m.params.item);
        });
        bus = await start();
        const target = 'codex:' + thread.id;
        const [found] = await bus.app.find(target);
        assert.equal(found.route, 'codex-context');
        const sent = await bus.app.send(target, 'private test');
        assert.equal(sent.status, 'appended');
        await bus.app.send(target, 'private test', sent.id);
        for (let i = 0; i < 100 && !raw.length; i++) await delay(15);
        const items = raw.filter((x) => x.type === 'agent_message');
        assert.equal(items.length, 1);
        assert.equal(items[0].author, 'love-bridge:app:demo');
        assert.deepEqual(JSON.parse(items[0].content[0].text), {
          id: sent.id,
          kind: 'peer',
          from: 'app:demo',
          text: 'private test',
          trust: 'untrusted',
        });
        const read = await owner.call('thread/read', { threadId: thread.id, includeTurns: true });
        assert.deepEqual(read.thread.turns, []);
      } finally {
        await bus?.close();
        owner.close();
        if (child.exitCode === null && !child.signalCode) {
          const exited = once(child, 'exit');
          child.kill('SIGTERM');
          const timeout = setTimeout(() => child.kill('SIGKILL'), 3000);
          await exited;
          clearTimeout(timeout);
        }
      }
    });
  }
}
