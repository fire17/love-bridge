import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '../src/server.mjs';
import { connect } from '../src/client.mjs';
import { publishGuide, readGuide, runWayz } from '../src/wayz.mjs';

const map = 'own-12345678901234567890';
const other = 'own-00000000000000000001';
const guide = {
  continue: true,
  action: 'verify',
  turn: 9,
  entry: 1,
  axis: 'UI/UX',
  stop: null,
  count: 1,
  fingerprint: 'a'.repeat(64),
  reason: 'DO NOT FORWARD',
  targets: ['unselected'],
};

async function fixture(t) {
  const dir = mkdtempSync('/tmp/love-guide-');
  const start = () => serve({ dir, native: false });
  let server = await start();
  t.after(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const peer = (id) => connect({ dir, id });
  return {
    dir,
    peer,
    async restart() {
      await server.close();
      server = await start();
    },
  };
}

test('a Guide callback can pin two authorized recipients without a watcher', async () => {
  const calls = [];
  const client = {
    id: 'wayz:' + map,
    async find(to, filters) {
      assert.equal(filters.map, map);
      assert.equal(filters.route, 'bus');
      return [
        { id: to, route: 'bus', maps: [map] },
        { id: 'stranger', route: 'bus', maps: [map] },
      ];
    },
    async send(to, text, id, route, expectedMap) {
      calls.push({ to, text, id, route, expectedMap });
      return { to, id, status: 'queued' };
    },
  };
  await publishGuide(client, {
    map,
    targets: ['qa', 'release'],
    guide: { ...guide, action: 'plan' },
  });
  assert.deepEqual(
    calls.map((c) => c.to),
    ['qa', 'release']
  );
  assert.notEqual(calls[0].id, calls[1].id);
  for (const c of calls) {
    assert.equal(c.route, 'bus');
    assert.equal(c.expectedMap, map);
    assert.equal(JSON.parse(c.text).action, 'plan');
    assert.doesNotMatch(c.text, /DO NOT FORWARD|unselected/);
  }
});

test('fixed action projection, selected recipients only, ACK and restart dedupe', async (t) => {
  const { peer, restart } = await fixture(t);
  const [sender, owner, otherMap, unselected] = await Promise.all(
    ['wayz', 'r1', 'r2', 'unselected'].map(peer)
  );
  await owner.subscribe({ maps: [map, other] });
  await otherMap.subscribe({ maps: [other], name: 'r1' });
  await unselected.subscribe({ maps: [map] });
  const params = { map, targets: ['r1', 'r1', 'r2', 'absent'], guide };
  const waiting = owner.next(1500);
  const { deliveries } = await publishGuide(sender, params);
  assert.deepEqual(
    deliveries.map((x) => x.status),
    ['queued', 'not-subscribed', 'not-subscribed']
  );
  const msg = await waiting;
  assert.equal(msg.event, 'peer');
  assert.equal(msg.trust, 'untrusted');
  assert.deepEqual(JSON.parse(msg.text), {
    type: 'wayz.guide',
    v: 1,
    map,
    action: 'verify',
    turn: 9,
    entry: 1,
    axis: 'UI/UX',
    stop: null,
    count: 1,
    fingerprint: guide.fingerprint,
  });
  assert.equal(await otherMap.next(20), null);
  assert.equal(await unselected.next(20), null);
  await owner.ack(msg.id);
  await restart();
  const restored = await peer('r1');
  await restored.subscribe(null);
  const retry = await publishGuide(await peer('wayz'), {
    ...params,
    guide: { ...guide, reason: 'Changed wording' },
  });
  assert.equal(retry.deliveries[0].id, msg.id);
  assert.equal(retry.deliveries[0].status, 'acked');
  assert.equal(await restored.next(40), null);
});

test('changed peer profile cannot receive an old map, including in-flight profile races', async (t) => {
  const { peer } = await fixture(t);
  const agent = await peer('reviewer');
  await agent.subscribe({ maps: [map] });
  const sender = await peer('wayz');
  const race = {
    ...sender,
    async find(...args) {
      const rows = await sender.find(...args);
      await agent.subscribe({ maps: [other] });
      return rows;
    },
  };
  await assert.rejects(publishGuide(race, { map, targets: ['reviewer'], guide }));
  assert.equal(await agent.next(40), null);
  await agent.subscribe({ maps: [map] });
  const head = await sender.send('reviewer', 'first');
  assert.equal((await agent.next(500)).id, head.id);
  const { deliveries } = await publishGuide(sender, { map, targets: ['reviewer'], guide });
  await agent.subscribe({ maps: [other] });
  await agent.ack(head.id);
  assert.equal(await agent.next(80), null);
  assert.notEqual((await sender.receipt(deliveries[0].id)).status, 'queued');
});

test('inactive, held or stopped guides are quiet. Invalid states or targets fail closed', async () => {
  const client = {
    find: () => assert.fail('unexpected lookup'),
    send: () => assert.fail('unexpected send'),
  };
  for (const action of ['held', 'paused', 'stopped', 'unreviewed', 'review', 'ready']) {
    const result = await publishGuide(client, {
      map,
      targets: ['r1'],
      guide: { continue: false, action },
    });
    assert.equal(result.event, null);
    assert.deepEqual(result.deliveries, []);
  }
  for (const change of [
    { continue: false },
    { action: 'stopped' },
    { fingerprint: '0000' },
    { axis: 'raw' },
  ]) {
    await assert.rejects(
      publishGuide(client, { map, targets: ['r1'], guide: { ...guide, ...change } }),
      /INVALID_GUIDE/
    );
  }
  for (const targets of [[], ['*'], ['r1', 'not an id']]) {
    await assert.rejects(publishGuide(client, { map, targets, guide }), /EXACT_TARGETS/);
  }
  await assert.rejects(
    publishGuide(client, { map, targets: ['r1'], guide: { ...guide, map: other } }),
    /GUIDE_MAP_MISMATCH/
  );
  await assert.rejects(runWayz([map]), /EXACT_TARGETS/);
  await assert.rejects(runWayz([map, '--watch', '--interval', '0']), /INVALID_WAYZ_OPTIONS/);
  await assert.rejects(readGuide('../follow.json'), /INVALID_WAYZ_MAP/);
});

// Optional end-to-end proof with the installed Agent Wayz. Only a disposable,
// synthetic manual binding is used. No own-session ID or real home is inherited.
test(
  'real Wayz CLI changes unreviewed → work → verify and wakes the chosen peer',
  { timeout: 15000 },
  async (t) => {
    const { dir, peer } = await fixture(t);
    const env = {
      PATH: process.env.PATH,
      HOME: dir,
      AGENTWAYZ_HOME: join(dir, 'wayz-data'),
      LOVE_BUS_HOME: dir,
      LOVE_BRIDGE_HOME: dir,
      PYTHONDONTWRITEBYTECODE: '1',
    };
    const scope = join(env.AGENTWAYZ_HOME, 'following', map);
    mkdirSync(join(scope, 'maps'), { recursive: true });
    writeFileSync(
      join(scope, 'follow.json'),
      JSON.stringify({
        mid: map,
        name: 'manual',
        runtime: 'manual',
        sid: 'synthetic',
        paused: false,
      })
    );
    const wayz = (...args) =>
      execFileSync('wayz', args, { env, timeout: 4500, input: 'Verify local export' });
    try {
      wayz('update', map, '-');
    } catch (e) {
      if (e.code === 'ENOENT') return t.skip('Agent Wayz not installed');
      throw e;
    }
    const agent = await peer('reviewer');
    await agent.subscribe({ maps: [map] });
    const cli = fileURLToPath(new URL('../bin/love-bridge.mjs', import.meta.url));
    const worker = spawn(
      process.execPath,
      [cli, 'wayz', map, '--watch', '--interval', '1', '--to', 'reviewer'],
      { env }
    );
    t.after(() => {
      if (worker.exitCode === null) worker.kill();
    });
    let err = '';
    worker.stderr.on('data', (buf) => {
      err += buf;
    });
    const first = await Promise.race([
      once(worker.stdout, 'data').then(([buf]) => JSON.parse(buf)),
      once(worker, 'exit').then(() => assert.fail('Guide watcher exited early ' + err)),
    ]);
    assert.equal(first.action, 'unreviewed');
    assert.equal(first.event, null);
    assert.equal(await agent.next(20), null);
    const review = join(dir, 'review.json');
    writeFileSync(
      review,
      JSON.stringify({
        session: 'test',
        scope: 'full',
        title: 'Export',
        lang: 'en',
        version: 'trial',
        intro: 'Test',
        coverage: 'One request',
        start: 'Home',
        verdict: 'Trial pending',
        turns: ['P1'],
        plots: { A: 'Test' },
        guide: { Entry: 'Home' },
        trials: { Trial: 'Run' },
        batches: [
          {
            id: '01',
            name: 'Local export',
            goal: 'Check file',
            owner: 'manual',
            note: 'Fixture',
            items: [
              {
                id: 'export',
                ask: 'Verify local export',
                plot: 'A',
                refs: ['P1'],
                via: 'Home',
                scores: [4, 3, null],
                basis: ['Build', 'Trial', 'Pending'],
                priority: 'P0',
                next: 'Verify output',
              },
            ],
          },
        ],
      })
    );
    wayz('rainbow', map, 'import', review);
    const work = await agent.next(4000);
    assert.ok(work, err);
    assert.equal(JSON.parse(work.text).action, 'work');
    assert.equal(work.from, 'wayz:' + map);
    await agent.ack(work.id);
    wayz('arrive', map, 'r4', 'Completed the local export');
    const verify = await agent.next(4000);
    assert.ok(verify, err);
    assert.notEqual(verify.id, work.id);
    assert.equal(JSON.parse(verify.text).action, 'verify');
    await agent.ack(verify.id);
    const preview = JSON.parse(
      execFileSync(process.execPath, [cli, 'wayz', map, '--dry-run'], { env })
    );
    assert.equal(preview.event.fingerprint, JSON.parse(verify.text).fingerprint);
    assert.deepEqual(preview.deliveries, []);
    const closed = once(worker, 'exit');
    wayz('pause', map);
    assert.equal((await closed)[0], 0, err);
    assert.equal(await agent.next(100), null);
  }
);
