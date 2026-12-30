// Run explicitly after installing the optional phone dependencies.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { identity } from '@fire17/p2p';
import { openPhone } from './channel.mjs';
import { serve } from '../src/server.mjs';
import { connect } from '../src/client.mjs';

async function stub() {
  const key = (await identity()).S;
  const node = new EventEmitter();
  const responses = [];
  const peer = { key, connected: true, send: async (msg) => responses.push(msg) };
  node.close = () => node.removeAllListeners();
  return {
    link: async () => ({ node, key }),
    receive: (text, other = peer) => node.emit('message', other, Buffer.from(text)),
    peer,
    responses,
  };
}

async function fixture(t) {
  const { link, receive, peer, responses } = await stub();
  const dir = mkdtempSync('/tmp/lb-p2p-');
  const peers = {},
    secrets = {};
  for (const id of ['p2p-phone', 'reviewer', 'other']) {
    const token = randomBytes(32).toString('hex');
    secrets[id] = token;
    peers[id] = {
      allow: id === 'p2p-phone' ? ['find', 'send'] : ['subscribe'],
      targets: ['reviewer'],
      sha256: createHash('sha256').update(token).digest('hex'),
    };
  }
  writeFileSync(dir + '/policy.json', JSON.stringify({ mode: 'allowlist', peers }), { mode: 0o600 });
  const bus = await serve({ dir, native: false });
  const user = (id) => connect({ dir, id, token: secrets[id] });
  const agent = await user('reviewer'),
    other = await user('other');
  await agent.subscribe({});
  await other.subscribe({});
  const gates = [];
  const start = async (approve, overrides = {}) => {
    const gate = await openPhone({
      dir,
      to: agent.id,
      token: secrets['p2p-phone'],
      peerKey: peer.key,
      approve,
      link,
      ...overrides,
    });
    gates.push(gate);
    return gate;
  };
  t.after(async () => {
    for (const g of gates) await g.cancel();
    await bus.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { start, receive, agent, peer, other, responses, user };
}

test('a probe consumes only PING in a throwaway inbox', async () => {
  const { link, receive, responses } = await stub();
  await assert.rejects(openPhone({ probe: true, to: 'agent', link }), /INVALID_PROBE/);
  const g = await openPhone({ probe: true, ttl: 5, link });
  receive('untrusted text');
  receive('ping');
  const result = await g.closed;
  assert.equal(result.status, 'acked');
  assert.equal(result.replied, true);
  assert.deepEqual(responses, ['PONG · Love Bridge · ACK']);
});
test('only the approved phone key and exact active listener can receive one reviewed event', async (t) => {
  const { start, receive, agent, peer, other, user } = await fixture(t);
  await assert.rejects(
    start(() => true, { token: 'no' }),
    /DENIED/
  );
  await assert.rejects(
    start(() => true, { to: 'other' }),
    /NO_LIVE_LISTENER/
  );
  await assert.rejects(
    start(() => true, { peerKey: 'invalid' }),
    /BAD_PHONE_KEY/
  );
  const gw = await user('p2p-phone');
  await assert.rejects(gw.find(), /DENIED/);
  await assert.rejects(gw.send(agent.id, 'not pinned', undefined, 'bus', true), /DENIED/);
  let resume,
    calls = 0;
  const g = await start((msg) => {
    assert(Object.isFrozen(msg));
    calls++;
    return new Promise((resolve) => {
      resume = resolve;
    });
  });
  receive('untrusted', { ...peer, key: (await identity()).S });
  receive('x'.repeat(1025));
  receive('bad\x1b[2J');
  receive('a\u202e');
  assert.equal(calls, 0);
  receive('בדיקה');
  receive('late text');
  assert.equal(calls, 1);
  assert.equal(await agent.next(60), null);
  resume(true);
  const msg = await agent.next(1000);
  assert.equal(msg.text, 'בדיקה');
  assert.equal(msg.trust, 'untrusted');
  assert.equal(msg.from, 'p2p-phone');
  await agent.ack(msg.id);
  assert.equal((await g.closed).status, 'queued');
  assert.equal(await other.next(50), null);
  assert.equal(await agent.next(50), null);
});
test('approval does not survive a replaced listener', async (t) => {
  const { start, receive, agent, user } = await fixture(t);
  let resolve;
  const gate = await start(
    () =>
      new Promise((r) => {
        resolve = r;
      })
  );
  receive('pending');
  await agent.unsubscribe();
  const replacement = await user('reviewer');
  await replacement.subscribe({});
  resolve(true);
  assert.equal((await gate.closed).status, 'unavailable');
  assert.equal(await replacement.next(80), null);
});
test('expired or cancelled gates cannot deliver a late approval', async (t) => {
  const { start, receive, agent } = await fixture(t);
  let resolve;
  const gate = await start(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
    { ttl: 1 }
  );
  receive('pending');
  assert.equal((await gate.closed).status, 'expired');
  resolve(true);
  await pause(30);
  assert.equal(await agent.next(60), null);
});
test('a local decline sends no content', async (t) => {
  const { start, receive, agent } = await fixture(t);
  const gate = await start(() => false);
  receive('pending');
  assert.equal((await gate.closed).status, 'declined');
  assert.equal(await agent.next(70), null);
});
