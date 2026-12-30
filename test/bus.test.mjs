import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { serve } from '../src/server.mjs';
import { connect } from '../src/client.mjs';
import { digest } from '../src/policy.mjs';
const bin = fileURLToPath(new URL('../bin/love-bridge.mjs', import.meta.url));

function fixture(t) {
  const dir = mkdtempSync('/tmp/love-test-');
  const run = (opts) => serve({ dir, native: false, ...opts });
  const client = (id, token) => connect({ dir, id, token });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, run, client };
}
async function waitFor(fn) {
  for (let i = 0; i < 100; i++) {
    if (await fn()) return;
    await delay(10);
  }
  assert.fail('timeout');
}

test('FIFO, duplicate keys, subscriber updates and isolation across clients', async (t) => {
  const { run, client } = fixture(t);
  const s = await run();
  try {
    const [app, agent, other, collision] = await Promise.all(
      ['app', 'agent', 'other', 'agent'].map((i) => client(i))
    );
    const topic = 'שילוב לבוס';
    await agent.subscribe({
      topic,
      plots: ['א', 'ב'],
      tags: ['QA'],
      name: 'רוני',
      harness: 'custom',
      purpose: 'test',
    });
    await assert.rejects(collision.subscribe({}), /ALREADY_LISTENING/);
    assert.equal((await app.find(topic, { plot: 'ב' }))[0].name, 'רוני');
    await agent.subscribe({ topic: 'new', project: 'orchid' });
    assert.deepEqual(await app.find(topic), []);
    const key = randomUUID();
    const a = await app.send('agent', 'א', key);
    assert.deepEqual(await app.send('agent', 'א', key), a);
    await assert.rejects(app.send('agent', 'ב', key), /ID_CONFLICT/);
    const b = await app.send('agent', 'ב');
    assert.equal((await agent.next(250)).id, a.id);
    assert.equal(await agent.next(10), null);
    await assert.rejects(other.receipt(a.id), /NOT_FOUND/);
    await assert.rejects(other.ack(a.id), /NOT_OUTSTANDING/);
    await assert.rejects(agent.ack(b.id), /NOT_OUTSTANDING/);
    await agent.ack(a.id);
    assert.equal((await agent.next(250)).text, 'ב');
    await agent.ack(b.id);
    assert.equal((await app.receipt(b.id)).status, 'acked');
    assert.equal((await app.send('agent', 'א', key)).status, 'acked');
    await assert.rejects(app.send('agent', 'a'.repeat(16385)), /INVALID_MESSAGE/);
    await assert.rejects(app.find('', { limit: -1 }), /INVALID_REQUEST/);
    await assert.rejects(app.send('bogus', 'hi'), /NOT_FOUND/);
    const pending = await app.send('agent', 'pending');
    await agent.unsubscribe();
    assert.equal((await app.receipt(pending.id)).status, 'cancelled');
    assert.deepEqual(await app.find('orchid'), []);
  } finally {
    await s.close();
  }
});

test('real SIGKILL, stale socket recovery and replay until ACK', async (t) => {
  const { dir, client, run } = fixture(t);
  async function boot() {
    const p = spawn(process.execPath, [bin, 'serve', '--no-native'], {
      env: { ...process.env, LOVE_BRIDGE_HOME: dir },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await once(p.stdout, 'data');
    return p;
  }
  const p = await boot();
  let id;
  try {
    const a = await client('app'),
      b = await client('agent');
    await b.subscribe({ name: 'QA' });
    await assert.rejects(run(), /BUS_ALREADY_RUNNING/);
    assert.equal(statSync(join(dir, 'bus.sock')).mode & 0o777, 0o600);
    id = (await a.send('agent', 'offline')).id;
    assert.equal((await b.next(1000)).id, id);
  } finally {
    const dead = once(p, 'exit');
    p.kill('SIGKILL');
    await dead;
  }
  const s = await run();
  try {
    const a = await client('app'),
      b = await client('agent');
    assert.equal((await a.find('QA'))[0].status, 'offline');
    const second = await a.send('agent', 'next');
    await b.subscribe(null);
    assert.equal((await b.next(1000)).id, id);
    await b.ack(id);
    assert.equal((await b.next(1000)).id, second.id);
    await b.ack(second.id);
    b.close();
    await waitFor(async () => (await a.status()).listening === 0);
    const r = await client('agent');
    await r.subscribe(null);
    assert.equal(await r.next(40), null);
    assert.equal((await a.receipt(id)).status, 'acked');
  } finally {
    await s.close();
  }
});

test('policy fails closed, filters before pagination, protects receipts and logs decisions without secrets or content', async (t) => {
  const { dir, client, run } = fixture(t);
  const path = join(dir, 'policy.json');
  writeFileSync(path, '{}', { mode: 0o600 });
  await assert.rejects(run(), /INVALID_POLICY/);
  const tokens = Object.fromEntries(
    ['sender', 'receiver', 'private', 'admin'].map((id) => [id, randomBytes(32).toString('hex')])
  );
  const rule = (id, allow, targets = []) => ({ sha256: digest(tokens[id]), allow, targets });
  writeFileSync(
    path,
    JSON.stringify({
      mode: 'allowlist',
      peers: {
        sender: rule('sender', ['find', 'send', 'receipt'], ['receiver']),
        receiver: rule('receiver', ['subscribe']),
        private: rule('private', ['subscribe']),
        admin: rule('admin', ['audit', 'status', 'find'], ['*']),
      },
    })
  );
  chmodSync(path, 0o644);
  await assert.rejects(run(), /POLICY_PERMISSIONS/);
  chmodSync(path, 0o600);
  const s = await run();
  try {
    await assert.rejects(client('sender', tokens.admin), /DENIED/);
    await assert.rejects(client('admin', ''), /DENIED/);
    const [a, b, c, admin] = await Promise.all(
      Object.entries(tokens).map(([id, token]) => client(id, token))
    );
    await b.subscribe({ name: 'shared-1' });
    await c.subscribe({ name: 'shared-2' });
    assert.deepEqual(
      (await a.find('shared', { limit: 1 })).map((r) => r.id),
      ['receiver']
    );
    assert.deepEqual(await a.find('shared-2'), []);
    assert.equal((await admin.find('')).length, 2);
    await assert.rejects(a.audit(), /DENIED/);
    await assert.rejects(a.stop(), /DENIED/);
    await assert.rejects(a.subscribe({ name: 'hijack' }), /DENIED/);
    await assert.rejects(a.send(c.id, 'top secret'), /DENIED/);
    const sent = await a.send(b.id, 'top secret');
    await b.ack((await b.next(250)).id);
    assert.equal((await a.receipt(sent.id)).status, 'acked');
    const audit = await admin.audit(100);
    assert.ok(audit.some((x) => x.action === 'send' && x.outcome === 'DENIED'));
    assert.ok(audit.some((x) => x.action === 'delivery' && x.outcome === 'acked'));
    for (const word of ['top secret', 'shared-2', ...Object.values(tokens)])
      assert.ok(!JSON.stringify(audit).includes(word));
  } finally {
    await s.close();
  }
});

test('malformed, oversized and chunked socket traffic stays isolated', async (t) => {
  const { run, client } = fixture(t);
  const s = await run();
  try {
    for (const invalid of ['[1,2]\n', 'bad json\n', 'X'.repeat(131073)]) {
      const socket = createConnection(s.path);
      const closed = once(socket, 'close');
      socket.write(invalid);
      await closed;
    }
    const socket = createConnection(s.path);
    socket.write('{"op":"hel');
    socket.write('lo","n":1,"v":1,"id":"test"}\n');
    assert.equal(JSON.parse((await once(socket, 'data'))[0]).result.v, 1);
    socket.destroy();
    const a = await client('active');
    assert.equal((await a.status()).mode, 'local');
  } finally {
    await s.close();
  }
});

test('extra adapter opt-in and durable dedupe with concurrent requests', async (t) => {
  const { run, client } = fixture(t);
  let calls = 0;
  const s = await run({
    extra: {
      example: {
        discover: () => [{ id: 'app:tester', name: 'test', route: 'example', harness: 'demo' }],
        send: async () => {
          calls++;
          await delay(20);
          return 'written';
        },
      },
    },
  });
  try {
    const app = await client('client');
    const key = randomUUID();
    await Promise.all(Array.from({ length: 10 }, () => app.send('app:tester', 'hello', key)));
    assert.equal(calls, 1);
    assert.equal((await app.receipt(key)).status, 'written');
    assert.equal((await app.find('test'))[0].route, 'example');
  } finally {
    await s.close();
  }
});

test('installed command flow with isolated bus, JSON, offline wait and shutdown', async (t) => {
  const { dir } = fixture(t);
  const env = { ...process.env, LOVE_BRIDGE_HOME: dir, LOVE_BRIDGE_ID: 'app:cli' };
  async function cmd(...args) {
    const p = spawn(process.execPath, [bin, ...args], { env });
    let out = '',
      err = '';
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.stderr.on('data', (d) => {
      err += d;
    });
    const [code] = await once(p, 'close');
    return { code, out, err };
  }
  const start = await cmd('start', '--no-native');
  assert.equal(start.code, 0, start.err);
  try {
    assert.equal(JSON.parse((await cmd('start', '--no-native')).out).pid, JSON.parse(start.out).pid);
    assert.equal(
      (await cmd('listen', '--id', 'a', '--name', 'test', '--timeout', '0.05', '--once')).code,
      3
    );
    const sent = JSON.parse((await cmd('send', 'a', 'Hello')).out);
    assert.equal(JSON.parse((await cmd('wait', '--id', 'a', '--timeout', '1')).out).id, sent.id);
    assert.equal(JSON.parse((await cmd('receipt', sent.id)).out).status, 'acked');
    assert.equal(JSON.parse((await cmd('unsubscribe', '--id', 'a')).out).status, 'closed');
    assert.deepEqual(JSON.parse((await cmd('find', '--json')).out), []);
  } finally {
    await cmd('stop');
    await waitFor(() => !existsSync(join(dir, 'bus.sock')));
  }
});

test('live search excludes disconnected inboxes and route pinning fails closed', async (t) => {
  const { run, client } = fixture(t);
  let writes = 0;
  const s = await run({
    extra: {
      sample: {
        discover: () => [{ id: 'peer', name: 'sample', route: 'sample' }],
        send: async () => {
          writes++;
          return 'written';
        },
      },
    },
  });
  try {
    const a = await client('app'),
      b = await client('peer');
    await b.subscribe({ name: 'B' });
    assert.equal((await a.find('', { live: true }))[0].route, 'bus');
    b.close();
    await waitFor(async () => (await a.find('', { live: true })).length === 0);
    const c = await client('peer');
    await c.unsubscribe();
    await assert.rejects(a.send('peer', 'stale intent', randomUUID(), 'bus'), /ROUTE_CHANGED/);
    assert.equal(writes, 0);
    assert.equal((await a.find('', { live: true }))[0].route, 'sample');
  } finally {
    await s.close();
  }
});

test('revoked send permission also denies unconsumed messages on restart', async (t) => {
  const { dir, client, run } = fixture(t);
  const first = await run();
  let id;
  try {
    const a = await client('a'),
      b = await client('b');
    await b.subscribe({ name: 'Inbox' });
    id = (await a.send('b', 'pending')).id;
  } finally {
    await first.close();
  }
  const token = randomBytes(32).toString('hex');
  writeFileSync(
    join(dir, 'policy.json'),
    JSON.stringify({
      mode: 'allowlist',
      peers: {
        b: { sha256: digest(token), allow: ['subscribe', 'receipt'], targets: [] },
      },
    }),
    { mode: 0o600 }
  );
  const second = await run();
  try {
    const b = await client('b', token);
    await b.subscribe(null);
    assert.equal(await b.next(50), null);
    assert.equal((await b.receipt(id)).status, 'denied');
  } finally {
    await second.close();
  }
});

test('batched requests respect backpressure and preserve order', async (t) => {
  const { run, client } = fixture(t);
  const s = await run();
  try {
    const a = await client('a'),
      b = await client('b');
    await b.subscribe({ name: 'Inbox' });
    const queued = await Promise.all(Array.from({ length: 128 }, (_, i) => a.send('b', String(i))));
    for (let i = 0; i < queued.length; i++) {
      const row = await b.next(500);
      assert.equal(row.id, queued[i].id);
      assert.equal(row.text, String(i));
      await b.ack(row.id);
    }
    assert.equal((await a.status()).queued, 0);
  } finally {
    await s.close();
  }
});

test('interrupted native outbox becomes unknown without a second native write', async (t) => {
  const { openStore } = await import('../src/store.mjs');
  const { dir, run, client } = fixture(t);
  const id = randomUUID();
  const prior = openStore(dir);
  prior.enqueue({ id, from: 'app', to: 'peer', text: 'Hello', route: 'foreign' });
  prior.close();
  let sends = 0;
  const server = await run({
    extra: {
      foreign: {
        discover: () => [{ id: 'peer', name: 'P', route: 'foreign' }],
        send: async () => {
          sends++;
          return 'written';
        },
      },
    },
  });
  try {
    const a = await client('app');
    assert.equal((await a.receipt(id)).status, 'unknown');
    assert.equal((await a.send('peer', 'Hello', id)).status, 'unknown');
    assert.equal(sends, 0);
    assert.ok((await a.audit()).some((e) => e.ref === id && e.outcome === 'unknown'));
  } finally {
    await server.close();
  }
});

test('queued peer bodies expire, audit and deduplication records age out', async (t) => {
  const { openStore } = await import('../src/store.mjs');
  const { dir } = fixture(t);
  const id = randomUUID();
  const store = openStore(dir);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  try {
    store.enqueue({ id, from: 'app', to: 'peer', text: 'example', route: 'bus' });
    Date.now.mock.mockImplementation(() => now + 86400001);
    store.purge();
    assert.equal(store.pending('peer'), undefined);
    assert.equal(store.receipt(id).status, 'expired');
    assert.equal(store.audit(1)[0].outcome, 'expired');
    Date.now.mock.mockImplementation(() => now + 86400000 * 9);
    store.purge();
    assert.equal(store.receipt(id), undefined);
    assert.deepEqual(store.audit(10), []);
  } finally {
    store.close();
  }
});

test('a browser approval cannot follow a replaced listener, replay, or survive a disconnect', async (t) => {
  const { run, client } = fixture(t);
  const s = await run();
  try {
    const old = await client('web-pair'),
      agent = await client('agent');
    await agent.subscribe({});
    await old.find(agent.id, { live: true, route: 'bus' });
    await assert.rejects(old.stop(), /DENIED/);
    agent.close();
    await waitFor(async () => !(await old.find('agent', { live: true })).length);
    const other = await client('agent');
    await other.subscribe(null);
    await old.find('agent', { live: true });
    await assert.rejects(old.send('agent', 'stale', randomUUID(), 'bus', true), /DENIED/);
    const pair = await client('web-pair');
    await pair.find('agent', { live: true });
    const receipt = await pair.send('agent', 'pending', randomUUID(), 'bus', true);
    const event = await other.next(1000);
    assert.equal(event.id, receipt.id);
    assert.equal(event.binding, undefined);
    await assert.rejects(pair.send('agent', 'again', randomUUID(), 'bus', true), /DENIED/);
    other.close();
    const monitor = await client('agent');
    await waitFor(async () => (await monitor.receipt(receipt.id)).status === 'cancelled');
    await monitor.subscribe(null);
    assert.equal(await monitor.next(30), null);
  } finally {
    await s.close();
  }
});

test('vitals expose aggregate resource readings and no peer profiles to a status client', async (t) => {
  const { run, client } = fixture(t);
  const server = await run();
  try {
    const agent = await client('agent:private');
    await agent.subscribe({ name: 'private name' });
    const s = await agent.status();
    const { cpuMicros, uptimeSeconds, heapUsedBytes, rssBytes, stateBytes } = s.resources;
    assert(cpuMicros > 0 && uptimeSeconds > 0 && heapUsedBytes > 0 && rssBytes > 0 && stateBytes > 0);
    assert(!JSON.stringify(s).includes('private'));
  } finally {
    await server.close();
  }
});
