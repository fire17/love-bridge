import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { connect } from '../src/client.mjs';
import { publishGuide } from '../src/wayz.mjs';
import { digest } from '../src/policy.mjs';
import { serve } from '../src/server.mjs';
import { requestWake } from '../src/wake.mjs';

const owner = randomUUID(),
  to = 'codex:' + owner,
  map = 'own-12345678901234567890',
  fingerprint = 'a'.repeat(64);
const event = {
  map,
  continue: true,
  action: 'work',
  turn: 3,
  entry: 2,
  stop: 1,
  count: 1,
  axis: 'Implementation',
  fingerprint,
  reason: 'private-canary',
  to: 'not-authorized',
};
const token = 'w'.repeat(40),
  targetToken = 't'.repeat(40);
const role = 'wayz:' + map;
async function fixture(t, grant) {
  const dir = mkdtempSync('/tmp/lb-wake-');
  if (grant)
    writeFileSync(
      join(dir, 'policy.json'),
      JSON.stringify({
        mode: 'allowlist',
        peers: {
          [role]: { sha256: digest(token), allow: grant, targets: [to] },
          [to]: { sha256: digest(targetToken), allow: ['subscribe'], targets: [] },
        },
      }),
      { mode: 0o600 }
    );
  const service = await serve({ dir, native: false });
  const listener = await connect({ id: to, dir, token: targetToken });
  await listener.subscribe({ maps: [map] });
  t.after(async () => {
    listener.close();
    await service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const sender = await connect({ id: role, dir, token });
  t.after(() => sender.close());
  if (grant?.includes('wake') || !grant) {
    await publishGuide(sender, { map, targets: [to], guide: event });
    const message = await listener.next(1000);
    assert.equal(message.from, role);
    await listener.ack(message.id);
  }
  const thread = { id: owner, source: 'vscode', ephemeral: false, status: { type: 'idle' } };
  const calls = [],
    starts = [];
  const state = { thread, loaded: [owner], queue: [], listener, starts, calls, dir };
  state.wake = (args = {}, deps = {}) =>
    requestWake(
      { map, to, fingerprint, run: true, ...args },
      {
        owner,
        dir,
        token,
        guide: async () => event,
        rpc: {
          open() {},
          close() {},
          async call(method, params) {
            calls.push(method);
            if (method === 'thread/read') {
              assert.deepEqual(params, { threadId: owner, includeTurns: false });
              return { thread };
            }
            if (method === 'thread/loaded/list') return { data: state.loaded, nextCursor: null };
            if (method === 'thread/queue/list') return { data: state.queue, nextCursor: null };
            if (method === 'turn/start') {
              starts.push(params);
              if (state.fail) throw Error('DISCONNECTED');
              return { turn: { id: randomUUID(), status: 'inProgress' } };
            }
            throw Error('unexpected operation');
          },
        },
        ...deps,
      }
    );
  return state;
}

test('readiness only, verified output, one persistent attempt and no leaked data', async (t) => {
  const f = await fixture(t, ['find', 'send', 'receipt', 'wake']);
  assert.deepEqual(await f.wake({ run: false }), { status: 'ready', wake: false });
  const file = join(f.dir, 'wake.sqlite');
  assert.equal(existsSync(file), false);
  assert.equal(f.starts.length, 0);
  const results = await Promise.all([f.wake(), f.wake()]);
  assert.equal(results.filter((r) => r.status === 'started' && r.wake).length, 1);
  assert.equal(f.starts.length, 1);
  const [params] = f.starts;
  assert.deepEqual(params.input, []);
  assert.equal(params.threadId, owner);
  assert.equal(params.toolOutput.name, 'wayz_guide');
  assert.equal(params.toolOutput.namespace, 'love_bridge');
  const { reason, to: fake, continue: flag, ...fields } = event;
  assert.deepEqual(JSON.parse(params.toolOutput.output), {
    ...fields,
    type: 'wayz.guide',
    v: 1,
    from: role,
    to,
    trust: 'untrusted',
  });
  assert.equal(readFileSync(file).includes('private-canary'), false);
  assert.equal((await f.wake()).status, 'duplicate');
  assert.equal(f.starts.length, 1);
});

test('refuse unloaded, busy, unrecognized, child, stale or inactive threads without resuming', async (t) => {
  const f = await fixture(t);
  for (const type of ['notLoaded', 'active', 'systemError', 'other']) {
    f.thread.status.type = type;
    assert.equal((await f.wake()).status, type === 'other' ? 'unknownState' : type);
  }
  f.thread.status.type = 'idle';
  f.loaded = [];
  assert.equal((await f.wake()).status, 'notLoaded');
  f.loaded = [owner];
  f.thread.id = randomUUID();
  assert.equal((await f.wake()).status, 'wrongThread');
  f.thread.id = owner;
  f.thread.parentThreadId = randomUUID();
  assert.equal((await f.wake()).status, 'unsupportedThread');
  delete f.thread.parentThreadId;
  f.queue = [{}];
  assert.equal((await f.wake()).status, 'queued');
  f.queue = [];
  const deps = {
    guide: async () => {
      f.thread.status.type = 'active';
      return event;
    },
  };
  let n = 0;
  assert.equal((await f.wake({}, { guide: () => (++n === 1 ? event : deps.guide()) })).status, 'active');
  assert.ok(
    f.calls.every((m) => ['thread/read', 'thread/loaded/list', 'thread/queue/list'].includes(m))
  );
  assert.equal(f.starts.length, 0);
});

test('exact owner, action, fingerprint, recheck and live subscription are mandatory', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.wake({ to: 'codex:' + randomUUID() })).status, 'wrongOwner');
  assert.equal((await f.wake({ fingerprint: 'foo' })).status, 'invalid');
  assert.equal((await f.wake({ fingerprint: 'f'.repeat(64) })).status, 'stale');
  const quiet = async () => ({ continue: false, action: 'paused' });
  assert.equal((await f.wake({}, { guide: quiet })).status, 'quiet');
  assert.equal(
    (await f.wake({}, { guide: () => ({ ...event, map: 'own-00000000000000000000' }) })).status,
    'unavailable'
  );
  assert.equal(f.calls.length, 0);
  const fresh = 'c'.repeat(64);
  assert.equal(
    (await f.wake({ fingerprint: fresh }, { guide: () => ({ ...event, fingerprint: fresh }) })).status,
    'not-acked'
  );
  let n = 0;
  assert.equal((await f.wake({}, { guide: () => (++n === 1 ? event : quiet()) })).status, 'quiet');
  await f.listener.unsubscribe();
  assert.equal((await f.wake()).status, 'not-subscribed');
  assert.equal(f.starts.length, 0);
});

test('an uncertain start remains reserved even when the client disconnects', async (t) => {
  const f = await fixture(t);
  f.fail = true;
  assert.deepEqual(await f.wake(), { status: 'unknown', wake: null });
  assert.equal((await f.wake()).status, 'duplicate');
  assert.equal(f.starts.length, 1);
});

test('sending rights never imply wake rights in allowlist mode', async (t) => {
  const f = await fixture(t, ['find', 'send', 'receipt']);
  assert.equal((await f.wake()).status, 'denied');
  assert.equal((await f.wake({}, { token: 'untrusted' })).status, 'denied');
  assert.equal(f.calls.length, 0);
});
