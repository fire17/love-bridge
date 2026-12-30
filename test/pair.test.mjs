import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { serve } from '../src/server.mjs';
import { connect } from '../src/client.mjs';
import { openPair } from '../src/pair.mjs';

const payload = { sender: 'אלכס', text: 'שלום\n<b>plain text</b>', fingerprint: 'AB'.repeat(32) };
const approve = p => ({ ticket: p.ticket, fingerprint: p.fingerprint, approved: true });

async function setup(t) {
  const dir = mkdtempSync('/tmp/love-pair-');
  let nativeAttempts = 0;
  const bus = await serve({ dir, native: false, extra: {
    example: {
      discover: () => [{ id: 'reviewer', name: 'External', route: 'example' }],
      send() { nativeAttempts++; return 'written'; }
    }
  } });
  const agent = await connect({ id: 'reviewer', dir });
  await agent.subscribe({ name: 'Review agent', project: 'private demo' });
  const pairs = [];
  t.after(async () => {
    for (const pair of pairs) pair.close();
    agent.close();
    await bus.close();
    rmSync(dir, { recursive: true, force: true });
    assert.equal(nativeAttempts, 0);
  });
  async function start(ttl = 30, to = agent.id) {
    const pair = await openPair({ to, ttl, dir });
    pairs.push(pair);
    const url = new URL(pair.url);
    const key = url.hash.slice(1);
    async function call(path, token = key, body = {}, extra = {}, method = 'POST') {
      return new Promise((resolve, reject) => {
        const data = method === 'POST' ? JSON.stringify(body) : '';
        const headers = { Origin: url.origin, 'Sec-Fetch-Site': 'same-origin',
          Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(data), ...extra };
        const req = request(url.origin + path, { method, headers }, res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString();
            resolve({ code: res.statusCode, headers: res.headers,
              value: res.headers['content-type']?.startsWith('application/json') ? JSON.parse(text) : text });
          });
        });
        req.on('error', reject);
        req.end(data);
      });
    }
    return { ...pair, call, key };
  }
  return { start, agent };
}

test('pair binds loopback, rejects foreign Host/Origin and never serves an agent directory', async t => {
  const { start } = await setup(t);
  const { url, call, key } = await start();
  assert.equal(new URL(url).hostname, '127.0.0.1');
  assert.equal(new URL(url).search, '');
  const page = await call('/', key, {}, {}, 'GET');
  assert.equal(page.code, 200);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.ok(!page.value.includes(key) && !page.value.includes('reviewer'));
  for (const extra of [{ Origin: 'https://other.invalid' }, { Origin: 'null' },
    { Host: 'other.invalid' }, { 'Sec-Fetch-Site': 'cross-site' }, { 'Content-Type': 'text/plain' }]) {
    const res = await call('/claim', key, {}, extra);
    assert.ok(res.code >= 400);
    assert.equal(res.headers['access-control-allow-origin'], undefined);
  }
  assert.equal((await call('/claim', 'wrong')).code, 403);
  assert.equal((await call('/claim', key, {}, {}, 'GET')).code, 403);
  const { session, to } = (await call('/claim')).value;
  assert.equal(to, 'reviewer');
  assert.notEqual(session, key);
  assert.equal((await call('/claim')).code, 403);
  for (const path of ['/find', '/send', '/status', '/audit', '/approve', '/../../src/client.mjs']) {
    assert.ok((await call(path, session)).code >= 400);
  }
});

test('pair approval is bound to the immutable preview, one fingerprint and one exact target', async t => {
  const { start, agent } = await setup(t);
  const { call, closed } = await start();
  const { session } = (await call('/claim')).value;
  assert.equal((await call('/preview', 'wrong', payload)).code, 403);
  for (const bad of [{ to: 'other' }, { fingerprint: 'forged' }, { text: 'ש'.repeat(2049) },
    { sender: '\u202e' }, { text: '' }, { text: 'a\x00b' }]) {
    assert.equal((await call('/preview', session, { ...payload, ...bad })).code, 400);
  }
  const stage = (await call('/preview', session, payload)).value;
  assert.ok(stage.ticket);
  assert.equal((await call('/preview', session, { ...payload, text: 'replaced' })).code, 409);
  for (const tamper of [{ approved: false }, { ticket: 'wrong' }, { fingerprint: 'CC'.repeat(32) },
    { text: 'changed' }, { to: 'other' }]) {
    assert.equal((await call('/approve', session, { ...approve(stage), ...tamper })).code, 409);
  }
  assert.equal(await agent.next(60), null);
  const decisions = await Promise.allSettled([1, 2].map(() => call('/approve', session, approve(stage))));
  assert.equal(decisions.filter(r => r.value?.value?.status === 'queued').length, 1);
  const msg = await agent.next(500);
  assert.equal(msg.id, (await closed).id);
  assert.equal(msg.text, payload.text);
  assert.equal(msg.from, 'web-pair');
  assert.equal(msg.trust, 'untrusted');
  await agent.ack(msg.id);
  assert.equal(await agent.next(60), null);
  assert.ok(!JSON.stringify(await agent.audit()).includes('plain text'));
});

test('pair cancellation, expiry, prefix, lost listener and fallback routes fail closed', async t => {
  const { start, agent } = await setup(t);
  await assert.rejects(start(301), /TTL_MUST_BE/);
  await assert.rejects(start(2, 'rev'), /NO_LIVE_LISTENER/);
  const a = await start();
  const sessionA = (await a.call('/claim')).value.session;
  await a.call('/preview', sessionA, payload);
  await a.call('/cancel', sessionA);
  assert.equal((await a.closed).status, 'cancelled');
  const b = await start(1);
  const sessionB = (await b.call('/claim')).value.session;
  const staged = (await b.call('/preview', sessionB, payload)).value;
  assert.equal((await b.closed).status, 'expired');
  await assert.rejects(b.call('/approve', sessionB, approve(staged)));
  assert.equal(await agent.next(60), null);
  const c = await start();
  const sessionC = (await c.call('/claim')).value.session;
  const stage = (await c.call('/preview', sessionC, payload)).value;
  await agent.unsubscribe();
  await c.call('/approve', sessionC, approve(stage));
  assert.equal((await c.closed).status, 'unavailable');
  await assert.rejects(start(), /NO_LIVE_LISTENER/);
});

// Use only isolated, fresh browser contexts. No hosted page or STUN service is required.
if (process.env.LOVE_BRIDGE_PLAYWRIGHT) {
  test('two Chromium contexts exchange a WebRTC message with explicit local approval', { timeout: 60000 }, async t => {
    const { chromium } = await import(process.env.LOVE_BRIDGE_PLAYWRIGHT);
    const { start, agent } = await setup(t);
    const browser = await chromium.launch({ executablePath: process.env.LOVE_BRIDGE_CHROME,
      headless: true, args: ['--disable-background-networking', '--disable-component-update'] });
    t.after(() => browser.close());
    const receiver = await browser.newPage({ viewport: { width: 1360, height: 900 } });
    const sender = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    for (const page of [receiver, sender]) {
      page.setDefaultTimeout(16000);
      page.on('pageerror', e => errors.push(e.message));
      await page.route('**/*', route => /^(file:|http:\/\/127\.0\.0\.1:)/.test(route.request().url())
        ? route.continue() : route.abort());
    }
    for (const outcome of ['cancelled', 'queued']) {
      const pair = await start(45);
      await receiver.goto(pair.url);
      await sender.goto(new URL('../docs/connect.html', import.meta.url).href);
      await receiver.click('#generate');
      assert.equal(new URL(receiver.url()).hash, '');
      await sender.fill('#invite', 'invalid');
      await sender.click('#generate');
      await sender.waitForSelector('#error');
      await receiver.waitForSelector('#signal');
      await sender.fill('#invite', await receiver.inputValue('#signal'));
      await sender.click('#generate');
      await sender.waitForSelector('#signal');
      await receiver.fill('#answer', await sender.inputValue('#signal'));
      await receiver.click('#connect');
      await sender.waitForSelector('#sender');
      await receiver.waitForSelector('body.paired');
      assert.equal(await receiver.innerText('#code'), await sender.innerText('#code'));
      await sender.fill('#sender', payload.sender);
      await sender.fill('#body', payload.text);
      assert.ok(await sender.isDisabled('#commit'));
      await sender.check('#confirmed');
      await sender.click('#commit');
      await receiver.waitForSelector('#review');
      assert.equal(await receiver.textContent('#message'), payload.text);
      assert.equal(await receiver.locator('#message b').count(), 0);
      assert.equal(await agent.next(80), null);
      assert.ok(await receiver.isDisabled('#commit'));
      for (const page of [receiver, sender])
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (outcome === 'cancelled') {
        await receiver.click('#decline');
        assert.equal(await agent.next(80), null);
      } else {
        await receiver.check('#confirmed');
        await receiver.click('#commit');
        const msg = await agent.next(1000);
        assert.equal(msg.text, payload.text);
        assert.equal(msg.from, 'web-pair');
        await agent.ack(msg.id);
      }
      assert.equal((await pair.closed).status, outcome);
      await sender.waitForSelector('#outcome');
      assert.equal(await sender.innerText('#result'), outcome === 'queued' ? 'Queued' : 'Declined');
    }
    assert.deepEqual(errors, []);
  });
}
