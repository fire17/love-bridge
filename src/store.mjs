import { love, routeId, errors, states } from './love.mjs';
import { DatabaseSync } from 'node:sqlite';
import { check } from './protocol.mjs';
import { digest } from './policy.mjs';
import { join } from 'node:path';

const DAY = 86400000;
export function openStore(dir) {
  // One lifetime lock, released by the kernel on exit, including SIGKILL.
  const guard = new DatabaseSync(join(dir, 'owner.sqlite'));
  try {
    guard.exec('BEGIN EXCLUSIVE');
  } catch {
    guard.close();
    check(false, 'BUS_ALREADY_RUNNING');
  }
  let db;
  try {
    db = new DatabaseSync(join(dir, 'mail.sqlite'));
    db.exec(`
      PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS subscriptions(id TEXT PRIMARY KEY, profile TEXT, until INTEGER);
      CREATE TABLE IF NOT EXISTS messages(
        id TEXT PRIMARY KEY, sender TEXT, target TEXT, hash TEXT, body TEXT, route TEXT,
        status TEXT, created INTEGER, updated INTEGER);
      CREATE INDEX IF NOT EXISTS inbox ON messages(target, status);
      CREATE TABLE IF NOT EXISTS audit(
        seq INTEGER PRIMARY KEY, at INTEGER, actor TEXT, action TEXT, target TEXT, ref TEXT, outcome TEXT);
    `);
    const columns = db.prepare('PRAGMA table_info(messages)').all();
    for (const key of ['map_scope', 'binding']) {
      if (!columns.some((c) => c.name === key))
        db.exec('ALTER TABLE messages ADD COLUMN ' + key + ' TEXT');
    }
  } catch (e) {
    guard.close();
    db?.close();
    throw e;
  }
  const cache = new Map();
  function stmt(sql) {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  }
  const run = (sql, ...args) => stmt(sql).run(...args);
  const get = (sql, ...args) => stmt(sql).get(...args);
  const all = (sql, ...args) => stmt(sql).all(...args);
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  function log(actor, action, outcome, target = null, ref = null) {
    run(
      'INSERT INTO audit(at,actor,action,target,ref,outcome) VALUES(?,?,?,?,?,?)',
      Date.now(),
      actor,
      action,
      target,
      ref,
      outcome
    );
  }
  function receipt(id) {
    return get(
      'SELECT id,sender AS "from",target AS "to",route,status,created,updated FROM messages WHERE id=?',
      id
    );
  }
  function enqueue({ id, from, to, text, route, expected, map, member, live, connection }) {
    const hash = digest(
      JSON.stringify(map || live ? [from, to, text, map ?? null, !!live] : [from, to, text])
    );
    const prior = get('SELECT hash FROM messages WHERE id=?', id);
    if (prior) {
      check(prior.hash === hash, 'ID_CONFLICT');
      log(from, 'send', 'duplicate', to, id);
      return { duplicate: receipt(id) };
    }
    const depth =
      route === 'bus'
        ? get("SELECT count(*) AS n FROM messages WHERE target=? AND status='queued'", to).n
        : 0;
    // Distinct custom adapters have a shared route kind. Preserve a mismatched pin.
    const pinned = expected !== undefined && expected !== route ? 255 : routeId(expected);
    const decision = love.lb_dispatch(
      routeId(route),
      pinned,
      1,
      map ? (member ? 1 : 2) : 0,
      !!connection,
      !!live,
      Buffer.byteLength(text),
      depth
    );
    check(decision >= 2 && decision <= 5, errors[decision - 10] || 'DENIED');
    const local = decision === 2;
    const status = local ? 'queued' : 'sending';
    const now = Date.now();
    transaction(() => {
      run(
        'INSERT INTO messages(id,sender,target,hash,body,route,status,created,updated,map_scope,binding) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        id,
        from,
        to,
        hash,
        local ? text : null,
        route,
        status,
        now,
        now,
        map ?? null,
        live ? connection : null
      );
      log(from, 'send', status, to, id);
    });
    return {};
  }
  function mark(id, status) {
    const item = receipt(id);
    if (!item || item.status === status) return item;
    const next = love.lb_transition(states.indexOf(item.status), states.indexOf(status));
    if (states[next] !== status) return item;
    return transaction(() => {
      run('UPDATE messages SET status=?, updated=?, body=NULL WHERE id=?', status, Date.now(), id);
      log(item.to, 'delivery', status, item.from, id);
      return receipt(id);
    });
  }
  function retire(where, args, status) {
    // Atomic status and audit updates, also when a whole inbox closes.
    const rows = all(
      "SELECT id,target,sender FROM messages WHERE status='queued' AND " + where,
      ...args
    );
    if (!rows.length) return [];
    const now = Date.now();
    for (const { id, target, sender } of rows) {
      run('UPDATE messages SET status=?,body=NULL,updated=? WHERE id=?', status, now, id);
      log(target, 'delivery', status, sender, id);
    }
    return rows;
  }
  function drop(id) {
    transaction(() => {
      run('DELETE FROM subscriptions WHERE id=?', id);
      retire('target=?', [id], 'cancelled');
      log(id, 'unsubscribe', 'closed');
    });
  }
  function purge() {
    const now = Date.now();
    const expired = transaction(() => retire('created<?', [now - DAY], 'expired'));
    run("DELETE FROM messages WHERE status NOT IN ('queued','sending') AND updated<?", now - 7 * DAY);
    run('DELETE FROM audit WHERE at<? OR seq <= (SELECT max(seq)-50000 FROM audit)', now - 7 * DAY);
    return expired;
  }
  // Native sends cannot safely be retried after a crash, even on a missing response.
  for (const item of all("SELECT id FROM messages WHERE status='sending'")) mark(item.id, 'unknown');
  transaction(() => retire('binding IS NOT NULL', [], 'cancelled'));
  purge();
  return {
    disconnect: (key) => transaction(() => retire('binding=?', [key], 'cancelled')),
    enqueue,
    mark,
    receipt,
    log,
    drop,
    purge,
    pending: (id) =>
      get(
        `SELECT id,sender AS "from",target AS "to",created,body AS text,map_scope AS map,binding
      FROM messages WHERE target=? AND status='queued' ORDER BY rowid LIMIT 1`,
        id
      ),
    audit: (n) => all('SELECT * FROM audit ORDER BY seq DESC LIMIT ?', n),
    count: () => get("SELECT count(*) AS n FROM messages WHERE status='queued'").n,
    save: (p, until) =>
      run('INSERT OR REPLACE INTO subscriptions VALUES(?,?,?)', p.id, JSON.stringify(p), until),
    subscriptions: () =>
      all('SELECT profile,until FROM subscriptions').map((row) => ({
        p: JSON.parse(row.profile),
        until: row.until,
      })),
    close() {
      db.close();
      guard.close();
    },
  };
}
