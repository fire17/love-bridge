#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { connect, messageId } from '../src/client.mjs';
import { join } from 'node:path';
import { home, check } from '../src/protocol.mjs';

const help = `Love Bridge  ·  local peer messages
  love-bridge start                       Start one local router, or show its status
  love-bridge demo                        Try an isolated two-client round trip
  love-bridge find [words]                Find sessions by name, ID, topic or project
    --live  --map ID  --harness NAME  --project PATH  --plot NAME  --route ROUTE  --limit N  --offset N
  love-bridge listen --id ID --name NAME  Subscribe and print messages as JSON lines
    --purpose TEXT  --topic TEXT  --project PATH  --harness NAME  --plot NAME (repeatable)
    --map ID (repeatable)  --tag NAME  --once  --timeout SECONDS
  love-bridge wait --id ID                Receive one message using a saved profile
  love-bridge unsubscribe --id ID         Close the inbox and cancel pending deliveries
  love-bridge send TARGET "text"          Send to an exact ID. Use - to read from stdin
    --id SENDER  --key UUID            Repeat the key and payload for safe retries
    --route ROUTE                      Refuse if the route changed since discovery
    --map ID                           Require an exact map subscription
  love-bridge wayz MAP --to ID         Publish guide events. Add --watch or --dry-run
  love-bridge wake --help             Check an opted-in Codex Guide wake
  love-bridge phone --probe           Test phone → isolated inbox → PONG using fire17/p2p
  love-bridge phone --to ID --peer KEY  Review one phone message locally
  love-bridge pair --to ID             Approve a one-time WebRTC message
  love-bridge receipt UUID                Check a delivery using the same --id
  love-bridge audit [--limit N]           Decisions and statuses, without bodies
  love-bridge policy                      Check local policy.json before starting
  love-bridge status | stop | serve       Inspect, stop or run in the foreground
  love-bridge vitals [--interval 5] [--watch] [--json]   CPU, memory, queue and routes
  love-bridge bench                       Measure socket queries against synthetic data

  Use --json for programs. Set LOVE_BRIDGE_ID or --id to select a sender.
  Routes: bus (subscription), claude-peer, codex-context (no wake), discovery (find only).
  Example: love-bridge find --route bus --plot release
  No text is ever typed into a terminal. Run love-bridge demo to try it privately.`;
const options = Object.fromEntries(
  [
    'id',
    'key',
    'name',
    'project',
    'purpose',
    'topic',
    'harness',
    'route',
    'limit',
    'offset',
    'timeout',
    'interval',
  ].map((name) => [name, { type: 'string' }])
);
for (const name of ['plot', 'tag', 'map']) options[name] = { type: 'string', multiple: true };
for (const name of ['once', 'json', 'help', 'no-native', 'live', 'watch'])
  options[name] = { type: 'boolean' };
options.help.short = 'h';
const out = (data) => console.log(JSON.stringify(data));
const current = () =>
  process.env.CODEX_THREAD_ID
    ? 'codex:' + process.env.CODEX_THREAD_ID
    : process.env.CLAUDE_CODE_SESSION_ID
      ? 'claude:' + process.env.CLAUDE_CODE_SESSION_ID
      : 'app:cli';

async function main() {
  process.umask(0o077);
  if (process.argv[2] === 'wake')
    return (await import('../src/wake.mjs')).runWake(process.argv.slice(3));
  if (process.argv[2] === 'wayz')
    return (await import('../src/wayz.mjs')).runWayz(process.argv.slice(3));
  if (process.argv[2] === 'phone')
    return (await import('../phone/cli.mjs')).runPhone(process.argv.slice(3));
  if (process.argv[2] === 'pair')
    return (await import('../src/pair.mjs')).runPair(process.argv.slice(3));
  const {
    values: v,
    positionals: [cmd, ...args],
  } = parseArgs({ options, allowPositionals: true });
  if (!cmd || cmd === 'help' || v.help) return console.log(help);
  if (cmd === 'demo') return import('../examples/demo.mjs');
  if (cmd === 'bench') return import('../examples/bench.mjs');
  check(cmd === 'listen' || (v.map?.length ?? 0) <= 1, 'INVALID_MAP');
  if (cmd === 'policy') {
    const { readPolicy } = await import('../src/policy.mjs');
    const path = join(home(), 'policy.json');
    const { mode } = readPolicy(path);
    return out({
      path,
      mode,
      scope: mode === 'local' ? 'shared OS account' : 'explicit identities and targets',
      reload: 'restart required',
    });
  }
  if (cmd === 'serve') {
    const { serve } = await import('../src/server.mjs');
    const s = await serve({ native: !v['no-native'] });
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => s.close());
    if (process.send) {
      process.send({ ready: true });
      process.disconnect();
    } else out({ ready: s.path, pid: process.pid });
    await s.closed;
    return;
  }
  const id = v.id || process.env.LOVE_BRIDGE_ID || process.env.LOVE_BUS_ID || current();
  if (cmd === 'start') {
    let existing;
    try {
      existing = await connect({ id });
    } catch (e) {
      if (!['ECONNREFUSED', 'ENOENT'].includes(e.code)) throw e;
    }
    if (existing) {
      try {
        return out(await existing.status());
      } finally {
        existing.close();
      }
    }
    const child = spawn(
      process.execPath,
      [
        '--max-semi-space-size=4',
        fileURLToPath(import.meta.url),
        'serve',
        ...(v['no-native'] ? ['--no-native'] : []),
      ],
      {
        cwd: '/',
        detached: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: Object.fromEntries(
          Object.entries(process.env)
            .filter(([k]) =>
              [
                'HOME',
                'PATH',
                'CODEX_HOME',
                'CLAUDE_CONFIG_DIR',
                'LOVE_BRIDGE_HOME',
                'LOVE_BRIDGE_CODEX_SOCKET',
                'LOVE_BUS_CODEX_SOCKET',
                'XDG_RUNTIME_DIR',
                'CLAUDE_CODE_TMPDIR',
                'TMPDIR',
              ].includes(k)
            )
            .concat([['LOVE_BRIDGE_HOME', home()]])
        ),
      }
    );
    await new Promise((resolve, reject) => {
      child.once('message', (m) => (m.ready ? resolve() : reject(Error(m.error))));
      child.once('exit', () => reject(Error('START_FAILED')));
      child.once('error', reject);
    });
    child.unref();
  }
  check(
    [
      'start',
      'status',
      'vitals',
      'stop',
      'audit',
      'find',
      'send',
      'receipt',
      'listen',
      'wait',
      'unsubscribe',
    ].includes(cmd),
    'UNKNOWN_COMMAND'
  );
  const c = await connect({ id });
  try {
    if (cmd === 'start' || cmd === 'status') return out(await c.status());
    if (cmd === 'vitals')
      return await (
        await import('../src/vitals.mjs')
      ).vitals(c, { interval: Number(v.interval ?? 5), watch: v.watch, json: v.json });
    if (cmd === 'stop') return out(await c.stop());
    if (cmd === 'audit') return out(await c.audit(Number(v.limit ?? 20)));
    if (cmd === 'receipt') return out(await c.receipt(args[0]));
    if (cmd === 'unsubscribe') return out(await c.unsubscribe());
    if (cmd === 'find') {
      const rows = await c.find(args.join(' '), {
        harness: v.harness,
        project: v.project,
        map: v.map?.[0],
        plot: v.plot?.[0],
        route: v.route,
        live: v.live,
        limit: Number(v.limit ?? 20),
        offset: Number(v.offset ?? 0),
      });
      if (v.json) return out(rows);
      if (!rows.length) return console.log('No matches. Try fewer words or remove a filter.');
      for (const r of rows) {
        const fields = [r.name, r.harness, r.status, r.route].filter(Boolean);
        console.log(fields.join('  ·  ') + '\n  ' + r.id);
        const about = [r.topic, r.purpose, r.project, ...(r.plots || []), ...(r.maps || [])].filter(
          Boolean
        );
        if (about.length) console.log('  ' + about.join('  ·  '));
      }
      return;
    }
    if (cmd === 'send') {
      check(args.length === 2, 'SEND_NEEDS_TARGET_AND_TEXT');
      const key = v.key ?? messageId();
      const result = await c
        .send(args[0], args[1] === '-' ? readFileSync(0, 'utf8') : args[1], key, v.route, v.map?.[0])
        .catch((e) => {
          if (e.message === 'DISCONNECTED') console.error('Check receipt ' + key + ' before retrying.');
          throw e;
        });
      out(result);
      if (
        ['refused', 'unknown', 'expired', 'denied', 'cancelled', 'unavailable', 'dropped'].includes(
          result.status
        )
      )
        process.exitCode = 2;
      return;
    }
    const seconds = Number(v.timeout ?? (cmd === 'wait' ? 60 : 0));
    check(Number.isFinite(seconds) && seconds >= 0 && seconds <= 86400, 'INVALID_TIMEOUT');
    const saved =
      cmd === 'wait'
        ? null
        : {
            name: v.name,
            harness:
              v.harness ||
              (id.startsWith('codex:') ? 'codex' : id.startsWith('claude:') ? 'claude-code' : 'app'),
            project: v.project ?? process.cwd(),
            purpose: v.purpose,
            topic: v.topic,
            tags: v.tag,
            maps: v.map,
            plots: v.plot,
          };
    const sub = await c.subscribe(saved);
    console.error(JSON.stringify({ listening: sub.id, name: sub.name }));
    do {
      const msg = await c.next(seconds * 1000);
      if (!msg) {
        console.error('No message or disconnected. Inbox retained.');
        process.exitCode = 3;
        break;
      }
      await new Promise((resolve, reject) =>
        process.stdout.write(JSON.stringify(msg) + '\n', (e) => (e ? reject(e) : resolve()))
      );
      await c.ack(msg.id);
    } while (!v.once && cmd !== 'wait');
  } finally {
    c.close();
  }
}
const hints = {
  ENOENT: 'Start the bus with love-bridge start.',
  ECONNREFUSED: 'Run love-bridge start.',
  NO_PEER_ROUTE: 'The session is indexed only. Ask its owner to subscribe, or select a loaded peer.',
  NOT_FOUND: 'Check the exact ID with love-bridge find or verify the sending identity.',
  MAP_MISMATCH: 'Select a subscriber registered on the exact map.',
  ROUTE_CHANGED: 'The selected route changed. Run love-bridge find again.',
  INVALID_POLICY: 'Check policy.json before restarting. See README.md.',
  ALREADY_LISTENING: 'Another client is listening as this ID.',
  NO_SUBSCRIPTION: 'Open an inbox first with love-bridge listen --id ID --name NAME.',
  DENIED: 'Check your identity, token and policy.',
  START_FAILED: 'Run love-bridge serve to see the startup error.',
  POLICY_PERMISSIONS: 'Use a private, owner-only policy.json file.',
  BRIDGE_UPGRADE_REQUIRED:
    'This daemon predates phone pinning. Restart once existing listeners are free.',
  PHONE_NEEDS_LOCAL_TERMINAL_AND_PEER_KEY:
    'Run in an interactive terminal with --to and --peer, or try phone --probe.',
  BAD_PHONE_KEY: 'Copy the exact 26-character phone contact key. See love-bridge phone --help.',
  NO_LIVE_LISTENER: 'Choose an authorized live bus subscriber.',
  UNKNOWN_COMMAND: 'Try love-bridge help.',
  INVALID_MESSAGE: 'Use a full target ID, 1–16384 bytes of text and a valid UUID key.',
};
main().catch((e) => {
  const key = e.busError || e.code || (Object.hasOwn(hints, e.message) ? e.message : 'FAILED');
  if (process.send) process.send({ error: key });
  else console.error(key, hints[key] || (key === 'FAILED' ? e.message : 'See love-bridge help.'));
  process.exitCode = 1;
});
