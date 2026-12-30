import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { digest } from '../src/policy.mjs';
import { connect } from '../src/client.mjs';
import { serve } from '../src/server.mjs';

const dir = mkdtempSync('/tmp/love-policy-');
const peers = {};
function grant(id, allow, targets = []) {
  const token = randomBytes(32).toString('hex');
  peers[id] = { sha256: digest(token), allow, targets };
  return { id, token, dir };
}

const operator = grant('admin', ['status', 'audit', 'stop']);
const sender = grant('app:builds', ['find', 'send', 'receipt'], ['agent:qa']);
const target = grant('agent:qa', ['subscribe']);
let bus;
try {
  writeFileSync(join(dir, 'policy.json'), JSON.stringify({ mode: 'allowlist', peers }), { mode: 0o600 });
  bus = await serve({ dir, native: false });
  const admin = await connect(operator);
  const app = await connect(sender);
  const agent = await connect(target);
  await agent.subscribe({ name: 'QA' });
  assert.equal((await app.find('QA'))[0].id, target.id);
  const receipt = await app.send(target.id, 'Check the build');
  await agent.ack((await agent.next(1000)).id);
  assert.equal((await app.receipt(receipt.id)).status, 'acked');
  await assert.rejects(app.send('agent:other', 'Outside scope'), /DENIED/);
  await assert.rejects(app.audit(), /DENIED/);
  console.log(
    (await admin.audit()).filter((e) => e.action === 'send').map((e) => [e.target, e.outcome])
  );
  app.close();
  agent.close();
  admin.close();
} finally {
  await bus?.close();
  rmSync(dir, { recursive: true, force: true });
}
