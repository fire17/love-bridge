import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { serve } from '../src/server.mjs';
import { connect } from '../src/client.mjs';

test(
  'Python app and JS listener discover each other, send and reply over one socket each',
  { timeout: 10000 },
  async () => {
    const dir = mkdtempSync('/tmp/love-polyglot-');
    const bus = await serve({ dir, native: false });
    try {
      const agent = await connect({ id: 'agent:review', dir });
      await agent.subscribe({
        name: 'רוני',
        harness: 'test',
        plots: ['release'],
        maps: ['Cedar-QA'],
        project: 'Cedar',
      });
      const child = promisify(execFile)(
        'python3',
        [
          '-B',
          '-c',
          `
from peer import Peer
with Peer('app:builds') as app:
    app.call('subscribe', profile={'name':'builds','project':'Cedar'})
    assert not app.find(map='cedar-qa')
    hit, = app.find('רוני', map='Cedar-QA', live=True, project='Cedar', plot='release')
    try:
        app.send(hit,'wrong map', map_id='cedar-qa')
        assert False
    except RuntimeError as error:
        assert str(error) == "MAP_MISMATCH"
    sent = app.send(hit,'גרסה 42', map_id='Cedar-QA')
    answer = app.receive()
    assert answer['from'] == hit['id'] and answer['trust'] == 'untrusted'
    assert app.call('receipt', id=sent['id'])['status'] == 'acked'
    app.call('ack', id=answer['id'])
    app.call('unsubscribe')
    print(answer['text'])
`,
        ],
        {
          cwd: new URL('../examples/', import.meta.url),
          env: { ...process.env, LOVE_BRIDGE_HOME: dir },
          timeout: 6000,
        }
      );
      const first = await agent.next(2500);
      assert.equal(first.map, 'Cedar-QA');
      assert.equal(first.text, 'גרסה 42');
      await agent.ack(first.id);
      const sent = await agent.send(first.from, 'קיבלתי', undefined, 'bus');
      assert.equal((await child).stdout.trim(), 'קיבלתי');
      assert.equal((await agent.receipt(sent.id)).status, 'acked');
      agent.close();
    } finally {
      await bus.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
