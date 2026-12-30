import { mkdtempSync, rmSync } from 'node:fs';
import { serve } from '../src/server.mjs';
import { connect } from '../src/client.mjs';
import assert from 'node:assert/strict';

const dir = mkdtempSync('/tmp/love-bench-');
const rows = Array.from({ length: 10000 }, (_, i) => ({
  id: 'demo:' + i,
  name: 'QA ' + i,
  topic: 'מובייל build ' + i,
  project: 'Orchid',
  plots: ['release' + (i % 10)],
  harness: 'sample',
  route: 'discovery',
}));
const t = performance.now();
const bus = await serve({
  dir,
  native: false,
  extra: { sample: { discover: () => rows } },
  refreshMs: 60000,
});
try {
  const app = await connect({ id: 'app:bench', dir });
  const startupMs = performance.now() - t;
  const samples = [];
  for (let i = 0; i < 1050; i++) {
    const start = performance.now();
    const [match] = await app.find('מובייל ' + (8000 + i), { plot: 'release' + (i % 10) });
    if (i >= 50) samples.push(performance.now() - start);
    assert.equal(match.id, 'demo:' + (8000 + i));
  }
  const listener = await connect({ id: 'test:receiver', dir });
  await listener.subscribe({ name: 'QA' });
  const local = [],
    acks = [];
  const payload = 'a'.repeat(128);
  for (let i = 0; i < 350; i++) {
    const start = performance.now();
    const sent = await app.send(listener.id, payload, undefined, 'bus');
    const event = await listener.next(1500);
    const arrived = performance.now();
    assert.equal(event.id, sent.id);
    assert.equal(event.text, payload);
    assert.equal((await listener.ack(event.id)).status, 'acked');
    const ack = performance.now();
    if (i >= 50) {
      local.push(arrived - start);
      acks.push(ack - start);
    }
  }
  assert.equal((await app.status()).queued, 0);
  listener.close();
  app.close();
  const summary = (values) => {
    values.sort((a, b) => a - b);
    return Object.fromEntries(
      [50, 95, 99].map((q) => ['p' + q + 'Ms', values[Math.ceil((values.length * q) / 100) - 1]])
    );
  };

  console.log(
    JSON.stringify({
      records: rows.length,
      queries: samples.length,
      startupMs,
      ...summary(samples),
      deliveries: local.length,
      bytes: payload.length,
      enqueueAndReceive: summary(local),
      throughAck: summary(acks),
    })
  );
} finally {
  await bus.close();
  rmSync(dir, { recursive: true, force: true });
}
