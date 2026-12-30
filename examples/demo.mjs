// No native discovery, user conversations or live identities in this example.
import { mkdtempSync, rmSync } from 'node:fs';
import { serve } from '../src/server.mjs';
import { connect } from '../src/client.mjs';
import assert from 'node:assert/strict';

const dir = mkdtempSync('/tmp/love-demo-');
const bus = await serve({ dir, native: false });
try {
  const app = await connect({ id: 'app:releases', dir });
  const agent = await connect({ id: 'agent:qa', dir });
  await agent.subscribe({
    name: 'Noa',
    harness: 'test',
    purpose: 'Review releases',
    topic: 'בדיקת גרסה',
    project: 'Orchid',
    plots: ['release', 'mobile'],
    tags: ['qa'],
  });
  const [match] = await app.find('בדיקת', { plot: 'mobile', project: 'Orchid' });
  console.log('Found', match.name, match.id, match.route);
  const sent = await app.send(match.id, 'Can you check build 42?', undefined, match.route);
  const event = await agent.next(2000);
  assert.equal(event.id, sent.id);
  assert.equal(event.trust, 'untrusted');
  console.log('Peer message', event.from, '→', event.to, event.text);
  await agent.ack(event.id);
  const final = await app.receipt(sent.id);
  assert.equal(final.status, 'acked');
  console.log('Receipt', sent.status, '→', final.status);
  await agent.unsubscribe();
  agent.close();
  app.close();
} finally {
  await bus.close();
  rmSync(dir, { recursive: true, force: true });
}
