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
  app.close();
  samples.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      records: rows.length,
      queries: samples.length,
      startupMs,
      p50Ms: samples[500],
      p95Ms: samples[950],
      p99Ms: samples[990],
    })
  );
} finally {
  await bus.close();
  rmSync(dir, { recursive: true, force: true });
}
