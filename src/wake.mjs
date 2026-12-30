// Local owner command only. There is no wake operation on the bus or phone gateway.
import { existsSync, lstatSync, openSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { connect } from './client.mjs';
import { CodexRPC } from './codex.mjs';
import { readPolicy } from './policy.mjs';
import { home, uuid, valid } from './protocol.mjs';
import { readGuide, projectGuide, deliveryKey } from './wayz.mjs';

const declined = (status) => ({ status, wake: false });
const socket = () =>
  process.env.LOVE_BRIDGE_CODEX_SOCKET ||
  process.env.LOVE_BUS_CODEX_SOCKET ||
  join(
    process.env.CODEX_HOME || join(homedir(), '.codex'),
    'app-server-control',
    'app-server-control.sock'
  );

async function readiness(rpc, threadId) {
  const { thread } = await rpc.call('thread/read', { threadId, includeTurns: false });
  if (thread?.id !== threadId) return 'wrongThread';
  const state = thread.status?.type;
  if (state !== 'idle')
    return ['active', 'notLoaded', 'systemError'].includes(state) ? state : 'unknownState';
  if (
    thread.ephemeral !== false ||
    thread.agentRole ||
    thread.agentNickname ||
    thread.parentThreadId ||
    thread.attachedToThreadId ||
    !['cli', 'vscode', 'appServer'].includes(thread.source)
  )
    return 'unsupportedThread';
  let cursor;
  for (let page = 0; page < 20; page++) {
    const result = await rpc.call('thread/loaded/list', { limit: 500, cursor });
    if (Array.isArray(result.data) && result.data.includes(threadId)) {
      const pending = await rpc.call('thread/queue/list', { threadId, limit: 1 });
      return Array.isArray(pending.data) && !pending.data.length && pending.nextCursor === null
        ? 'ready'
        : 'queued';
    }
    if (!result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return 'notLoaded';
}

function ledger(dir, write) {
  const file = join(dir, 'wake.sqlite');
  if (write) {
    try {
      closeSync(openSync(file, 'wx', 0o600));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  if (existsSync(file)) {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077)
      throw Error('UNSAFE_LEDGER');
  } else if (!write) return;
  const db = new DatabaseSync(file, { readOnly: !write });
  try {
    db.exec('PRAGMA busy_timeout = 1500');
    if (write)
      db.exec(`CREATE TABLE IF NOT EXISTS attempts(
      target TEXT, map TEXT, fingerprint TEXT, state TEXT, turn TEXT, created INTEGER,
      PRIMARY KEY(target,map,fingerprint));
      CREATE UNIQUE INDEX IF NOT EXISTS launching ON attempts(target) WHERE state='launching'`);
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

function permitted(client, dir, token, to) {
  const policy = readPolicy(join(dir, 'policy.json'));
  return (
    policy.mode === client.mode &&
    policy.authenticate(client.id, token) &&
    ['find', 'send', 'receipt', 'wake'].every((op) => policy.allow(client.id, op, to))
  );
}

export async function requestWake(
  { map, to, fingerprint, run = false },
  {
    dir = home(),
    owner = process.env.CODEX_THREAD_ID,
    guide = readGuide,
    rpc = new CodexRPC(),
    token = process.env.LOVE_BRIDGE_TOKEN || process.env.LOVE_BUS_TOKEN,
  } = {}
) {
  if (!valid(uuid, owner) || to !== 'codex:' + owner) return declined('wrongOwner');
  if (
    !valid(/^own-[a-f0-9]{20}$/, map) ||
    !valid(/^[a-f0-9]{64}$/, fingerprint) ||
    typeof run !== 'boolean'
  )
    return declined('invalid');
  const from = 'wayz:' + map;
  const key = [to, map, fingerprint];
  let client,
    db,
    reserved = false;
  try {
    client = await connect({ id: from, dir, token });
    if (!permitted(client, dir, token, to)) return declined('denied');
    db = ledger(dir, false);
    if (db?.prepare('SELECT 1 FROM attempts WHERE target=? AND map=? AND fingerprint=?').get(...key))
      return declined('duplicate');
    db?.close();
    db = undefined;
    const current = async () => {
      const event = projectGuide(map, await guide(map));
      if (!event) return declined('quiet');
      if (event.fingerprint !== fingerprint) return declined('stale');
      const rows = await client.find(to, { map, live: true, route: 'bus', limit: 100 });
      const match = rows.some(
        (row) =>
          row.id === to &&
          row.route === 'bus' &&
          row.status === 'listening' &&
          Array.isArray(row.maps) &&
          row.maps.includes(map)
      );
      if (!match) return declined('not-subscribed');
      return { event };
    };
    const first = await current();
    if (!first.event) return first;
    await rpc.open(socket());
    const ready = await readiness(rpc, owner);
    if (ready !== 'ready' || !run) return declined(ready);
    const last = await current();
    if (!last.event) return last;
    if (!permitted(client, dir, token, to)) return declined('denied');
    const receiptId = deliveryKey(from, to, last.event);
    let receipt;
    try {
      receipt = await client.receipt(receiptId);
    } catch (error) {
      if (error.code === 'NOT_FOUND') return declined('not-acked');
      throw error;
    }
    if (
      receipt?.id !== receiptId ||
      receipt.route !== 'bus' ||
      receipt.status !== 'acked' ||
      receipt.from !== from ||
      receipt.to !== to
    )
      return declined('not-acked');
    const final = await readiness(rpc, owner);
    if (final !== 'ready') return declined(final);
    const payload = { ...last.event, from, to, trust: 'untrusted' };
    db = ledger(dir, true);
    // Commit before the RPC. An ambiguous disconnect must never cause a retry.
    const inserted = db
      .prepare("INSERT OR IGNORE INTO attempts VALUES (?,?,?,'launching',NULL,?)")
      .run(...key, Date.now());
    if (!inserted.changes) return declined('duplicateOrBusy');
    reserved = true;
    const result = await rpc.call('turn/start', {
      threadId: owner,
      input: [],
      turnTrigger: 'love-bridge-guide',
      toolOutput: {
        namespace: 'love_bridge',
        name: 'wayz_guide',
        output: JSON.stringify(payload),
        retain: true,
      },
    });
    const turnId = result?.turn?.id;
    if (!valid(uuid, turnId)) throw Error('NO_TURN_ID');
    db.prepare(
      "UPDATE attempts SET state='started',turn=? WHERE target=? AND map=? AND fingerprint=?"
    ).run(turnId, ...key);
    return { status: 'started', wake: true, turnId, receiptId };
  } catch (error) {
    if (reserved) {
      try {
        db.prepare("UPDATE attempts SET state='unknown' WHERE target=? AND map=? AND fingerprint=?").run(
          ...key
        );
      } catch {
        /* keep the reservation */
      }
      return { status: 'unknown', wake: null };
    }
    return declined(error.code === 'DENIED' ? 'denied' : 'unavailable');
  } finally {
    db?.close();
    rpc.close();
    client?.close();
  }
}

const help = `love-bridge wake --map MAP --to "codex:$CODEX_THREAD_ID" --fingerprint HEX64 (--check | --run)
  --check  Readiness only. No turn is started.
  --run    Start one explicitly authorized Guide turn in an idle, loaded, subscribed thread.
           Run only after the owner has approved and claimed this exact acknowledged Guide.
           May incur model costs. See WAKE.md.`;
export async function runWake(args) {
  if (!args.length || args.includes('--help')) return console.log(help);
  process.umask(0o077);
  let result;
  try {
    const { values: v } = parseArgs({
      args,
      options: {
        map: { type: 'string' },
        to: { type: 'string' },
        fingerprint: { type: 'string' },
        check: { type: 'boolean' },
        run: { type: 'boolean' },
      },
    });
    result = Boolean(v.run) === Boolean(v.check) ? declined('invalid') : await requestWake(v);
  } catch {
    result = declined('invalid');
  }
  console.log(JSON.stringify(result));
  if (!['ready', 'started'].includes(result.status)) process.exitCode = 2;
}
