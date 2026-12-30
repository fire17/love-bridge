import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Directory, readCodex } from '../src/index.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'love-index-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}

const record = (id, fields = {}) => ({
  id,
  name: 'Index inspector',
  harness: 'codex',
  status: 'indexed',
  route: 'discovery',
  purpose: 'Quality checks',
  topic: 'Data integrity',
  project: '/src/Blue',
  updatedAt: 100,
  plots: ['מַיִם', 'Orchid'],
  tags: ['résumé'],
  ...fields,
});

test('Hebrew and English partial search across fields with exact filters', () => {
  const dir = new Directory();
  dir.replace('codex', [record('codex:winter', { name: 'קשת בענן' }), record('codex:summer')]);
  assert.equal(dir.size, 2);
  for (const q of ['מים', 'מַיִם', 'oRcHiD', 'InTeGr', 'resume', 'résu', 'qua', 'dex:', 'INDExeD']) {
    assert.equal(dir.search({ q }).length, 2, q);
  }
  const filter = { project: '/SRC/Blue', route: 'discovery', harness: 'codex', plot: 'מים' };
  assert.deepEqual(
    dir.search({ ...filter, q: 'קשׁת   iTy WiN' }).map((x) => x.id),
    ['codex:winter']
  );
  assert.equal(dir.search({ ...filter, plot: 'מי' }).length, 0);
  assert.equal(dir.search({ ...filter, project: 'blue' }).length, 0);
  assert.equal(dir.search({ q: 'winter summer' }).length, 0);
  assert.equal(dir.search({ q: 'integd' }).length, 0);
});

test('bus subscription shadows every discovery field and its old search keys', () => {
  const dir = new Directory();
  const id = 'codex:1';
  const local = record(id);
  const sub = { id, route: 'bus', name: 'River', plots: ['A'] };
  dir.replace('codex', [local]);
  dir.upsert('bus', sub);
  assert.equal(dir.size, 1);
  assert.deepEqual(dir.get(id), sub);
  assert.equal(dir.search({ q: 'integrity' }).length, 0);
  assert.equal(dir.search({ plot: 'מים' }).length, 0);
  dir.replace('codex', [{ ...local, name: 'Revised' }]);
  assert.equal(dir.search({ q: 'revised' }).length, 0);
  const copy = dir.search()[0];
  copy.plots.push('B');
  sub.plots.push('C');
  assert.deepEqual(dir.get(id).plots, ['A']);
  dir.remove('bus', id);
  assert.equal(dir.get(id).name, 'Revised');
  assert.equal(dir.search({ q: 'River' }).length, 0);
  dir.replace('codex', []);
  assert.equal(dir.search().length, 0);
  assert.equal(dir.get(id), undefined);
  assert.equal(dir.size, 0);
});

test('exact ID/name outranks partial matches, then live routes, then recency', () => {
  const dir = new Directory();
  dir.replace('codex', [
    record('codex:new', { updatedAt: 500 }),
    record('codex:old', { name: 'Index' }),
    record('codex:live', { route: 'codex-context' }),
  ]);
  dir.upsert('claude', record('claude:f', { route: 'claude-peer', updatedAt: 200 }));
  dir.upsert('bus', record('bus:x', { route: 'bus', purpose: 'codex:old' }));
  const ids = (options) => dir.search(options).map((r) => r.id);
  assert.deepEqual(ids(), ['bus:x', 'claude:f', 'codex:live', 'codex:new', 'codex:old']);
  assert.deepEqual(ids({ offset: 1, limit: 2 }), ['claude:f', 'codex:live']);
  assert.deepEqual(ids({ q: 'index', limit: 2 }), ['codex:old', 'bus:x']);
  assert.deepEqual(ids({ q: 'codex:old', limit: 1 }), ['codex:old']);
  const allowed = (id) => id === 'codex:new';
  assert.deepEqual(
    dir.search({ limit: 1 }, allowed).map((x) => x.id),
    ['codex:new']
  );
  assert.deepEqual(
    dir.search({ limit: 1, q: 'index' }, allowed).map((x) => x.id),
    ['codex:new']
  );
  assert.deepEqual(dir.search({ offset: 1, route: 'discovery' }, allowed), []);
  dir.remove('claude', 'claude:f');
  assert.deepEqual(ids({ route: 'claude-peer' }), []);
  assert.deepEqual(ids({ offset: 1, limit: 1 }), ['codex:live']);
});

test('readCodex uses only unarchived metadata from the latest numeric schema', (t) => {
  const home = fixture(t);
  const path = join(home, 'state_10.sqlite');
  writeFileSync(join(home, 'state_9.sqlite'), 'stale');
  writeFileSync(join(home, 'session_index.jsonl'), '{"id":"stale"}');
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE threads(id, name, title, first_user_message, agent_role, agent_nickname,
                         source, cwd, archived, archived_at, updated_at, updated_at_ms);
    INSERT INTO threads VALUES
      ('a', 'Atlas', 'PRIVATE', 'PRIVATE', 'QA', 'helper', 'cli', '/src', 0, NULL, 10, 1234),
      ('b', '', 'PRIVATE', 'PRIVATE', 'UX', 'Swan', 'vscode', '/docs', 0, NULL, 20, NULL),
      ('c', 'archived', NULL, NULL, NULL, NULL, 'cli', '/old', 1, NULL, 30, NULL),
      ('d', 'archived', NULL, NULL, NULL, NULL, 'cli', '/old', 0, 30, 30, NULL);
  `);
  db.close();
  const rows = readCodex(home).sort((a, b) => a.id.localeCompare(b.id));
  assert.equal(JSON.stringify(rows).includes('PRIVATE'), false);
  assert.deepEqual(
    rows.map((x) => [x.id, x.name, x.harness, x.project, x.topic, x.updatedAt, x.route]),
    [
      ['codex:a', 'Atlas', 'codex-cli', '/src', 'QA', 1234, 'discovery'],
      ['codex:b', 'Swan', 'codex', '/docs', 'UX', 20000, 'discovery'],
    ]
  );
  const locked = new DatabaseSync(path);
  try {
    locked.exec('BEGIN EXCLUSIVE');
    assert.deepEqual(readCodex(home), []);
    locked.exec('DELETE FROM threads; COMMIT');
    assert.deepEqual(readCodex(home), []);
  } finally {
    locked.close();
  }
});

test('subagent metadata is marked only for child threads, across source formats', (t) => {
  const home = fixture(t);
  const db = new DatabaseSync(join(home, 'state_5.sqlite'));
  db.exec(`
    CREATE TABLE threads(id, source, thread_source, agent_path);
    INSERT INTO threads VALUES
      ('root', 'vscode', NULL, NULL),
      ('a', '{"subagent":{"thread_spawn":{}}}', NULL, NULL),
      ('b', 'subAgent', NULL, NULL),
      ('c', 'other', 'sub_agent', NULL),
      ('d', NULL, NULL, '/root/researcher');
  `);
  db.close();
  const rows = readCodex(home);
  assert.equal('subagent' in rows.find((x) => x.id === 'codex:root'), false);
  assert.deepEqual(
    rows
      .filter((x) => x.subagent === true)
      .map((x) => x.id)
      .sort(),
    ['codex:a', 'codex:b', 'codex:c', 'codex:d']
  );
});

test('legacy title metadata and JSONL fallback honor metadata boundaries', (t) => {
  const home = fixture(t);
  assert.deepEqual(readCodex(home), []);
  writeFileSync(
    join(home, 'session_index.jsonl'),
    [
      '{"id":"1","thread_name":"Old"}',
      '{"id":"2","thread_name":"Gone"}',
      '{"id":"2","archived":true}',
      'corrupt',
      '{"id":"1","thread_name":"New","updated_at":"2026-01-01T00:00:00Z","text":"PRIVATE"}',
      '{"id":"bad id"}',
      '{"id":"3"',
    ].join('\n')
  );
  const rows = readCodex(home);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'New');
  assert.equal(rows[0].updatedAt, Date.UTC(2026, 0, 1));
  assert.equal(JSON.stringify(rows).includes('PRIVATE'), false);
  const legacy = new DatabaseSync(join(home, 'state.sqlite'));
  legacy.exec(
    "CREATE TABLE threads(id, title, preview); INSERT INTO threads VALUES ('old','Old display','PRIVATE')"
  );
  legacy.close();
  assert.equal(readCodex(home)[0].name, 'Old display');
});

test('selective queries across 10,000 synthetic sessions', (t) => {
  const dir = new Directory();
  const records = Array.from({ length: 10000 }, (_, i) =>
    record('codex:' + i, {
      name: 'Blue team ' + i,
      purpose: 'סוכן בדיקות ' + i,
      updatedAt: i,
    })
  );
  const start = performance.now();
  dir.replace('codex', records);
  const built = performance.now();
  const times = [];
  for (let i = 0; i < 1000; i++) {
    const n = 1000 + ((i * 337) % 9000);
    const before = performance.now();
    const hits = dir.search({ q: 'בדיק BLUE ' + n, plot: 'מים' });
    times.push(performance.now() - before);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, 'codex:' + n);
  }
  times.sort((a, b) => a - b);
  t.diagnostic(
    '10k build ' +
      (built - start).toFixed(1) +
      ' ms. 1k mixed-language lookups p50 ' +
      times[499].toFixed(3) +
      ' ms, p95 ' +
      times[949].toFixed(3) +
      ' ms, no socket.'
  );
});

test('Claude history discovery uses only UUID filenames and project slugs, never contents', async (t) => {
  const { claudeFiles } = await import('../src/claude-index.mjs');
  const { mkdirSync, symlinkSync } = await import('node:fs');
  const home = fixture(t),
    folder = join(home, 'projects', '-src-cedar');
  mkdirSync(folder, { recursive: true });
  const id = '607cd0a1-789c-4995-96ff-505f48e7f842';
  const file = join(folder, id + '.jsonl');
  writeFileSync(file, '{"text":"PRIVATE"}');
  symlinkSync(file, join(folder, '007cd0a1-789c-4995-96ff-505f48e7f842.jsonl'));
  writeFileSync(join(folder, 'extra.jsonl'), 'ignored');
  const rows = await claudeFiles(home);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'claude:' + id);
  assert.equal(rows[0].project, '-src-cedar');
  assert.equal(rows[0].route, 'discovery');
  assert.ok(!JSON.stringify(rows).includes('PRIVATE'));
});

test('broad ranking matches the narrow path through pagination, visibility and source updates', () => {
  const dir = new Directory();
  const many = Array.from({ length: 520 }, (_, i) =>
    record('i:' + i, {
      name: i === 71 ? 'topic' : 'topic ' + i,
      topic: 'topic',
      updatedAt: i,
      route: i % 5 ? 'discovery' : 'bus',
    })
  );
  const visible = (id) => id !== 'i:72';
  dir.replace('bulk', many);
  const slim = new Directory();
  const select = many.filter((_, i) => i % 3 === 2);
  slim.replace('one', select);
  const chosen = new Set(select.map((x) => x.id));
  const subset = (id) => visible(id) && chosen.has(id);
  for (const offset of [0, 18, 80, 119]) {
    const args = { q: 'topic', limit: 25, offset };
    assert.deepEqual(dir.search(args, subset), slim.search(args, subset));
  }
  dir.replace('bulk', many);
  const before = dir.get('i:71');
  many[71].name = 'other';
  many[71].tags.push('new-term');
  assert.deepEqual(dir.get('i:71'), before);
  dir.replace('bulk', many);
  assert.equal(dir.search({ q: 'new-term' })[0].id, 'i:71');
});
