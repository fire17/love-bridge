import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';

const fold = (value) =>
  String(value ?? '')
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .trim();
const array = (value) => (Array.isArray(value) ? value : []);
import { love, routeId } from './love.mjs';
const rank = (route) => love.lb_priority(routeId(route));
const byRoute = (a, b) => b.live - a.live || b.time - a.time || a.id.localeCompare(b.id);

function entry(record) {
  const { id, harness, project, status, route, topic, purpose } = record;
  const name = fold(record.name);
  const key = fold(id);
  const parts = [
    key,
    name,
    harness,
    project,
    status,
    topic,
    purpose,
    ...array(record.plots),
    ...array(record.tags),
    ...array(record.maps),
  ];
  return {
    record,
    id,
    name,
    key,
    text: parts.map(fold).join('\0'),
    time: Number(record.updatedAt) || 0,
    live: rank(route),
  };
}

// A small inverted index makes partial IDs, paths and Hebrew substrings searchable.
// The final substring check rejects out-of-order or cross-field trigram matches.
function* postings({ record, text }) {
  for (const field of ['harness', 'project', 'route']) yield field + ':' + fold(record[field]);
  for (const map of array(record.maps)) yield 'map:' + map;
  for (const plot of array(record.plots)) yield 'plot:' + fold(plot);
  for (let i = 0; i + 3 <= text.length; i++) yield text.slice(i, i + 3);
}

export class Directory {
  #sources = new Map();
  #entries = new Map();
  #index = new Map();
  #ordered;

  get size() {
    return this.#entries.size;
  }
  counts() {
    const counts = Object.create(null);
    for (const { record } of this.#entries.values())
      counts[record.route] = (counts[record.route] || 0) + 1;
    return counts;
  }
  get(id) {
    return structuredClone(this.#entries.get(id)?.record);
  }

  replace(source, records) {
    const previous = this.#sources.get(source);
    const next = new Map();
    // Metadata scans often return thousands of unchanged rows. Keep the private
    // snapshots already indexed, never a caller-owned mutable object.
    for (const record of records) {
      const old = previous?.get(record.id);
      next.set(record.id, old && isDeepStrictEqual(record, old) ? old : structuredClone(record));
    }
    this.#sources.set(source, next);
    if (previous) for (const id of previous.keys()) if (!next.has(id)) this.#refresh(id);
    for (const [id, record] of next) if (previous?.get(id) !== record) this.#refresh(id);
  }

  upsert(source, record) {
    if (!this.#sources.has(source)) this.#sources.set(source, new Map());
    this.#sources.get(source).set(record.id, structuredClone(record));
    this.#refresh(record.id);
  }

  remove(source, id) {
    if (this.#sources.get(source)?.delete(id)) this.#refresh(id);
  }

  #refresh(id) {
    // A subscription shadows the entire underlying record, including search keys.
    let winner = this.#sources.get('bus')?.get(id);
    if (!winner) {
      for (const source of this.#sources.values()) {
        const candidate = source.get(id);
        if (candidate && (!winner || rank(candidate.route) > rank(winner.route))) winner = candidate;
      }
    }
    const old = this.#entries.get(id);
    if (isDeepStrictEqual(winner, old?.record)) return;
    this.#ordered = undefined;
    if (old) {
      for (const key of postings(old)) {
        const set = this.#index.get(key);
        if (set?.delete(old) && !set.size) this.#index.delete(key);
      }
      this.#entries.delete(id);
    }
    if (!winner) return;
    const row = entry(winner);
    this.#entries.set(id, row);
    for (const key of postings(row)) {
      let set = this.#index.get(key);
      if (!set) this.#index.set(key, (set = new Set()));
      set.add(row);
    }
  }

  search({ q = '', harness, project, plot, map, route, live, limit = 20, offset = 0 } = {}, visible) {
    const query = fold(q);
    const terms = query ? [...new Set(query.split(/\s+/))] : [];
    const filters = [];
    for (const [field, value] of Object.entries({ harness, project, plot, map, route })) {
      if (!value) continue;
      const set = this.#index.get(field + ':' + (field === 'map' ? value : fold(value)));
      if (!set) return [];
      filters.push(set);
    }

    // Only iterate the most selective set. Long queries do not allocate intersections.
    let candidates = filters.slice().sort((a, b) => a.size - b.size)[0];
    for (const term of terms) {
      for (let i = 0; i + 3 <= term.length; i++) {
        const set = this.#index.get(term.slice(i, i + 3));
        if (!set) return [];
        if (!candidates || set.size < candidates.size) candidates = set;
      }
    }
    const end = offset + limit;
    if (!candidates && !query && !live) {
      this.#ordered ??= [...this.#entries.values()].sort(byRoute);
      const rows = visible ? this.#ordered.filter((row) => visible(row.id)) : this.#ordered;
      return rows.slice(offset, end).map((row) => structuredClone(row.record));
    }
    // For a broad query, iterate in tie-break order and bucket by the bounded
    // Love rank. This avoids sorting thousands of matches on each keystroke.
    const broad = (candidates?.size ?? this.size) > Math.max(256, this.size / 4);
    if (broad) this.#ordered ??= [...this.#entries.values()].sort(byRoute);
    const buckets = broad ? Array.from({ length: 17 }, () => []) : null;
    const hits = [];
    for (const row of broad ? this.#ordered : (candidates ?? this.#entries.values())) {
      if (broad && candidates && !candidates.has(row)) continue;
      if (visible && !visible(row.id)) continue;
      if (live && (!row.live || row.record.status === 'offline')) continue;
      if (!filters.every((set) => set.has(row)) || !terms.every((term) => row.text.includes(term)))
        continue;
      const score = love.lb_rank(
        routeId(row.record.route),
        !!query && row.key === query,
        !!query && row.name === query,
        row.name.startsWith(query),
        row.name.includes(query)
      );
      if (buckets) {
        if (buckets[score].length < end) buckets[score].push(row);
      } else hits.push({ score, row });
    }
    if (buckets)
      return buckets
        .reverse()
        .flat()
        .slice(offset, end)
        .map((row) => structuredClone(row.record));
    hits.sort((a, b) => b.score - a.score || byRoute(a.row, b.row));
    return hits.slice(offset, end).map((hit) => structuredClone(hit.row.record));
  }
}

function subagent(row) {
  return !!(
    row.agent_nickname ||
    row.agent_role ||
    row.agent_path ||
    /sub[_ -]?agent/i.test(JSON.stringify([row.source, row.thread_source]))
  );
}

const safeId = (id) => typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9:_.@-]{0,120}$/.test(id);
const clean = (value, max) =>
  typeof value === 'string'
    ? value
        .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ')
        .trim()
        .slice(0, max)
    : '';

function metadata(row) {
  const id = 'codex:' + row.id;
  const stamp = row.updated_at ?? row.created_at;
  const number = Number(stamp);
  const updatedAt =
    row.updated_at_ms ??
    (Number.isFinite(number) ? (number < 1e11 ? number * 1000 : number) : Date.parse(stamp));
  const label = [row.name, row.thread_name, row.agent_nickname, row.legacy_title].find(
    (value) => typeof value === 'string' && value.trim() && !/[\r\n]/.test(value)
  );
  return {
    id,
    harness: ['cli', 'codex-cli', 'exec'].includes(row.source) ? 'codex-cli' : 'codex',
    ...(subagent(row) ? { subagent: true } : {}),
    name: clean(label, 96) || id,
    project: clean(row.cwd, 512),
    topic: clean(row.agent_role, 180),
    purpose: '',
    tags: [],
    plots: [],
    status: 'indexed',
    route: 'discovery',
    updatedAt: Number(updatedAt) || 0,
  };
}

function sqliteRecords(file) {
  const db = new DatabaseSync(file, { readOnly: true, timeout: 25 });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF;');
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(threads)')
        .all()
        .map((x) => x.name)
    );
    if (!columns.has('id')) return [];
    // Only explicitly selected metadata crosses the SQLite boundary. In recent Codex
    // versions title may hold the original prompt even when a display name exists.
    const select = [
      'id',
      'name',
      'thread_name',
      'agent_nickname',
      'agent_role',
      'agent_path',
      'source',
      'thread_source',
      'cwd',
      'updated_at',
      'updated_at_ms',
      'created_at',
    ].filter((name) => columns.has(name));
    if (columns.has('title') && !columns.has('name') && !columns.has('thread_name')) {
      select.push('CASE WHEN length(title) <= 96 THEN title END AS legacy_title');
    }
    const where = ["typeof(id) = 'text'", "id != ''"];
    if (columns.has('archived')) where.push('coalesce(archived, 0) = 0');
    if (columns.has('archived_at')) where.push('coalesce(archived_at, 0) = 0');
    return db
      .prepare('SELECT ' + select.join(',') + ' FROM threads WHERE ' + where.join(' AND '))
      .all()
      .filter((row) => safeId(row.id))
      .map(metadata);
  } finally {
    db.close();
  }
}

function jsonRecords(file) {
  if (statSync(file).size > 32 * 1024 * 1024) return [];
  const records = new Map();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!safeId(row?.id)) continue;
    if (row.archived || row.archived_at || row.deleted) records.delete(row.id);
    else
      records.set(
        row.id,
        metadata({
          id: row.id,
          thread_name: row.thread_name,
          updated_at: row.updated_at,
          source: subagent(row) ? 'subagent' : row.source,
        })
      );
  }
  return [...records.values()];
}

// The newest state DB is authoritative. Never resurrect older or archived rows by
// falling back on a busy, damaged, incompatible or legitimately empty state DB.
export function readCodex(home) {
  try {
    const file = readdirSync(home)
      .filter((name) => /^state(?:_\d+)?\.sqlite$/.test(name))
      .sort((a, b) => Number(b.match(/\d+/)?.[0] ?? 0) - Number(a.match(/\d+/)?.[0] ?? 0))[0];
    return file ? sqliteRecords(join(home, file)) : jsonRecords(join(home, 'session_index.jsonl'));
  } catch {
    return [];
  }
}
