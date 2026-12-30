// Explicit opt-in. Only sends PING to this process's disposable test mailbox.
import assert from 'node:assert/strict';
import { openPhone } from './channel.mjs';
if (process.env.LOVE_BRIDGE_LIVE_P2P !== '1' || !process.env.LOVE_BRIDGE_PLAYWRIGHT)
  throw Error('Opt in and set the Playwright module path. See PHONE.md.');
const { webkit, devices } = await import(process.env.LOVE_BRIDGE_PLAYWRIGHT);
const browser = await webkit.launch({
  headless: true,
  executablePath: process.env.LOVE_BRIDGE_WEBKIT || undefined,
});
let gateway;
try {
  const tab = await browser.newPage({ ...devices['iPhone 15'] });
  gateway = await openPhone({ probe: true, ttl: 90 });
  await tab.goto(gateway.url, { waitUntil: 'domcontentloaded' });
  await tab.waitForFunction(() => document.getElementById('mykey')?.textContent.length === 26);
  assert.equal(await tab.inputValue('#peerkey'), gateway.url.split('#')[1]);
  await tab.waitForTimeout(1200);
  const start = performance.now();
  await tab.click('#connect');
  await tab.waitForFunction(() =>
    document.getElementById('log').textContent.includes('secure channel established')
  );
  const connected = performance.now();
  await tab.fill('#msg', 'PING');
  await tab.click('#send');
  await tab.waitForFunction(() =>
    document.getElementById('log').textContent.includes('PONG · Love Bridge · ACK')
  );
  const received = performance.now();
  const result = await gateway.closed;
  assert.equal(result.status, 'acked');
  assert.equal(result.replied, true);
  console.log(
    JSON.stringify({
      test: 'WebKit iPhone 15 emulation, same host, public WSS',
      connectMs: connected - start,
      fillTapAndPongMs: received - connected,
      inboxAndAckMs: result.localMs,
    })
  );
} finally {
  await gateway?.cancel();
  await browser.close();
}
