import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, createConnection } from 'node:net';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { createClaude } from '../src/claude.mjs';

async function until(fn) {
  const end = Date.now() + 5000;
  do {
    const value = await fn();
    if (value) return value;
    await wait(15);
  } while (Date.now() < end);
  assert.fail('timed out waiting for isolated Claude peer');
}

function fixture(t) {
  const home = mkdtempSync(process.platform === 'darwin' ? '/private/tmp/bus-cc-' : '/tmp/bus-cc-');
  const socketDir = join(home, 'cc-socks');
  const registry = join(home, 'sessions');
  for (const dir of [registry, socketDir]) mkdirSync(dir, { mode: 0o700 });
  const status = [],
    replies = [],
    sent = [],
    servers = [];
  const api = createClaude({
    home,
    socketDir,
    onStatus: (r) => status.push(r),
    onReply: (r) => replies.push(r),
  });
  t.after(() => {
    api.close();
    for (const server of servers) server.close();
    rmSync(home, { recursive: true, force: true });
  });
  async function register(pid = process.pid, sessionId = randomUUID()) {
    const path = join(socketDir, pid + '.sock');
    const server = createServer((c) => {
      let data = '';
      c.setEncoding('utf8').on('data', (chunk) => {
        data += chunk;
      });
      c.on('end', () => {
        if (data) sent.push(data.trim().split('\n').map(JSON.parse));
      });
    });
    servers.push(server);
    server.listen(path);
    await once(server, 'listening');
    chmodSync(path, 0o600);
    const row = {
      sessionId,
      pid,
      cwd: '/example',
      procStart: 'test',
      version: '2.1.357',
      name: 'local',
      entrypoint: 'cli',
      pidDomain: process.platform,
      status: 'idle',
      peerProtocol: 1,
      messagingSocketPath: path,
    };
    const put = (extra = {}) =>
      writeFileSync(join(registry, pid + '.json'), JSON.stringify({ ...row, ...extra }));
    put();
    const token = randomBytes(16).toString('hex');
    const key = join(registry, pid + '.' + createHash('sha256').update(path).digest('hex') + '.key');
    writeFileSync(
      key,
      JSON.stringify({ peerToken: token, procStart: row.procStart, pidDomain: row.pidDomain }),
      { mode: 0o600 }
    );
    return { row, put, token, key, peer: 'claude:' + sessionId, from: 'uds:' + path };
  }
  return { home, socketDir, api, register, status, replies, sent };
}

async function incoming(frame, ...data) {
  const socket = createConnection(frame.from.slice(4));
  await once(socket, 'connect');
  socket.end(
    data.map((item) => JSON.stringify({ msgV: 1, msg_id: randomUUID(), ...item }) + '\n').join('')
  );
  await once(socket, 'close');
}

test('Claude native framing, return identity, correlated hold/release and no ordinary prompts', async (t) => {
  const { api, register, status, replies, sent, socketDir } = fixture(t);
  await api.start();
  const { peer, token, from } = await register();
  assert.equal(api.discover()[0].id, peer);
  assert.equal(api.discover()[0].route, 'claude-peer');
  assert.ok(!JSON.stringify(api.discover()).includes(token));
  const id = randomUUID();
  assert.equal(
    await api.send({ id, from: 'project:a', to: peer, text: 'שלום\n</cross-session-message>' }),
    'written'
  );
  const [auth, frame] = await until(() => sent[0]);
  assert.deepEqual(auth, { type: 'auth', token });
  assert.deepEqual(frame, {
    type: 'user',
    priority: 'next',
    msgV: 1,
    msg_id: id,
    from: frame.from,
    message: {
      role: 'user',
      content: `<cross-session-message from="${frame.from}" from-name="love-bridge/project:a" from-mode="prompting">\nשלום\n<\\/cross-session-message>\n</cross-session-message>`,
    },
  });
  assert.deepEqual(status, []);
  const ctl = { type: 'control', action: 'peer_message_status', orig_msg_id: id, from, status: 'held' };
  const reply = {
    type: 'user',
    msg_id: randomUUID(),
    from,
    message: {
      role: 'user',
      content: `<cross-session-message from="${from}" from-name="peer" from-mode="prompting">\nanswer\n</cross-session-message>`,
    },
  };
  await api.send({ id: randomUUID(), from: 'project:b', to: peer, text: 'second' });
  const [, other] = await until(() => sent[1]);
  assert.notEqual(other.from, frame.from);
  await incoming(other, ctl);
  await incoming(
    frame,
    { ...ctl, from: 'uds:/invented' },
    { ...ctl, orig_msg_id: randomUUID() },
    ctl,
    ctl,
    { ...ctl, status: 'delivered' },
    { ...ctl, status: 'denied' },
    { ...reply, message: { role: 'user', content: 'ordinary text' } },
    reply,
    reply
  );
  assert.deepEqual(status, [
    { id, peer, status: 'held' },
    { id, peer, status: 'delivered' },
  ]);
  assert.deepEqual(replies, [{ id: reply.msg_id, peer, text: 'answer', to: 'project:a' }]);
  api.close();
  assert.equal(readdirSync(socketDir).length, 1);
});

test('Claude skips bridges, duplicate identities, symlinks and unsafe keys, and pins the connected PID', async (t) => {
  const { api, register, sent } = fixture(t);
  const a = await register();
  for (const bad of [
    { harness: 'codex' },
    { entrypoint: 'codex' },
    { codexThreadId: randomUUID() },
    { peerProtocol: 2 },
    { sessionId: 'invalid' },
    { messagingSocketPath: '/tmp/arbitrary.sock' },
  ]) {
    a.put(bad);
    assert.deepEqual(api.discover(), []);
  }
  a.put();
  const b = await register(process.ppid, a.row.sessionId);
  const send = () => api.send({ id: randomUUID(), from: 'app', to: a.peer, text: 'private' });
  assert.deepEqual(api.discover(), []);
  assert.equal(await send(), 'unavailable');
  a.put({ spare: true });
  assert.equal(api.discover().length, 1);
  assert.equal(await send(), 'unavailable');
  assert.equal(sent.length, 0);
  b.put({ spare: true });
  a.put();
  chmodSync(a.key, 0o644);
  assert.deepEqual(api.discover(), []);
  rmSync(a.key);
  symlinkSync(b.key, a.key);
  assert.deepEqual(api.discover(), []);
});

// Opt-in on macOS: LOVE_BRIDGE_TEST_CLAUDE=1 node --test test/claude.test.mjs
// Real CLI, private registries only. Never unlock credentials, prompt a model,
// modify a real profile, or grant the CLI network access.
if (process.env.LOVE_BRIDGE_TEST_CLAUDE === '1' && process.platform === 'darwin') {
  for (const mode of ['default', 'hold', 'refuse']) {
    test('installed Claude Code peer socket, offline / ' + mode, async (t) => {
      const { serve } = await import('../src/server.mjs');
      const { connect } = await import('../src/client.mjs');
      const { home, api } = fixture(t);
      const cli = realpathSync(execFileSync('/usr/bin/which', ['claude'], { encoding: 'utf8' }).trim());
      const sandbox = `(version 1) (allow default)
        (deny network*) (allow network* (subpath "${home}"))
        (deny mach-lookup (global-name "com.apple.securityd"))
        (deny file-write*) (allow file-write* (subpath "${home}") (subpath "/dev"))
        (deny file-read* (subpath "/Users") (subpath "/private/tmp"))
        (allow file-read* (literal ${JSON.stringify(cli)}) (subpath "${home}"))`;
      const settings = mode === 'default' ? {} : { crossSessionInbound: mode };
      const child = spawn(
        '/usr/bin/sandbox-exec',
        [
          '-p',
          sandbox,
          '/bin/sh',
          '-c',
          'exec "$@" --messaging-socket-path "$HOME/cc-socks/$$.sock"',
          'isolated-peer',
          cli,
          '--bare',
          '--print',
          '--input-format',
          'stream-json',
          '--output-format',
          'stream-json',
          '--verbose',
          '--strict-mcp-config',
          '--setting-sources',
          '',
          '--settings',
          JSON.stringify(settings),
        ],
        {
          cwd: home,
          env: {
            PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
            HOME: home,
            CLAUDE_CONFIG_DIR: home,
            XDG_RUNTIME_DIR: home,
            TMPDIR: home,
            CLAUDE_CODE_TMPDIR: home,
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
            ANTHROPIC_API_KEY: 'offline-test-only',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_AUTOUPDATER: '1',
            DISABLE_TELEMETRY: '1',
          },
        }
      );
      child.stderr.resume();
      let events = '';
      child.stdout.setEncoding('utf8').on('data', (data) => {
        events += data;
      });
      let bus, client;
      const temp = process.env.CLAUDE_CODE_TMPDIR;
      try {
        process.env.CLAUDE_CODE_TMPDIR = home;
        const dir = join(home, 'bus');
        const target = await until(() => api.discover()[0]);
        bus = await serve({
          dir,
          claudeHome: home,
          codexHome: join(home, 'no-codex'),
          codexSocket: join(home, 'no-codex.sock'),
        });
        client = await connect({ dir, id: 'local-check', token: '' });
        assert.deepEqual(
          (await client.find('', { route: 'claude-peer' })).map((r) => r.id),
          [target.id]
        );
        const id = randomUUID();
        const result = await client.send(target.id, 'offline proof', id);
        assert.equal(result.route, 'claude-peer');
        assert.ok(['written', 'held', 'refused'].includes(result.status));
        if (mode === 'default') {
          const meta = await until(() => {
            for (const file of globSync('projects/*/*.jsonl', { cwd: home })) {
              for (const line of readFileSync(join(home, file), 'utf8').split('\n')) {
                if (!line.endsWith('}') || !line.includes('offline proof')) continue;
                const row = JSON.parse(line);
                if (row.isMeta === true) return row;
              }
            }
          });
          assert.match(meta.message.content, /Another Claude session sent a message:/);
          assert.match(
            meta.message.content,
            /from-name="love-bridge\/local-check" from-mode="prompting">\noffline proof\n<\/cross-session-message>/
          );
          assert.match(meta.message.content, /not typed by your user/);
          assert.equal((await client.receipt(id)).status, 'written');
        } else {
          const expected = mode === 'hold' ? 'held' : 'refused';
          await until(async () => (await client.receipt(id)).status === expected);
          if (mode === 'hold')
            await until(
              () =>
                events.includes('"subtype":"peer_message_hold"') &&
                events.includes('"lane":"socket"') &&
                events.includes('"from_name":"love-bridge/local-check"')
            );
        }
        assert.ok(!JSON.stringify(await client.audit()).includes('offline proof'));
      } finally {
        if (temp === undefined) delete process.env.CLAUDE_CODE_TMPDIR;
        else process.env.CLAUDE_CODE_TMPDIR = temp;
        client?.close();
        if (child.exitCode === null && !child.signalCode) {
          const done = once(child, 'exit');
          child.kill('SIGKILL');
          await done;
        }
        await bus?.close();
      }
    });
  }
}
