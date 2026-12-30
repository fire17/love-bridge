import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { watch } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { connect } from './client.mjs';
import { check, identity, plain, valid } from './protocol.mjs';
import { love } from './love.mjs';

const execute = promisify(execFile);
const isMap = (map) => valid(/^own-[0-9a-f]{20}$/, map);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const axes = ['Implementation', 'Discoverability', 'UI/UX'];
const actions = ['', 'work', 'plan', 'verify'];
const quiet = ['ready', 'paused', 'stopped', 'review', 'held', 'unreviewed'];

// Only the owning worker can ask Wayz for this projection. No session lookup,
// transcript access, map edits, Stop handler or identity override.
export async function readGuide(map) {
  check(isMap(map), 'INVALID_WAYZ_MAP');
  const env = { PYTHONDONTWRITEBYTECODE: '1' };
  for (const name of [
    'PATH',
    'HOME',
    'TMPDIR',
    'LANG',
    'AGENTWAYZ_HOME',
    'CODEX_THREAD_ID',
    'CLAUDE_CODE_SESSION_ID',
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  try {
    const { stdout } = await execute('wayz', ['guide', map, '--json'], {
      env,
      timeout: 15000,
      maxBuffer: 65536,
    });
    const guide = JSON.parse(stdout);
    check(plain(guide) && (guide.map === undefined || guide.map === map), 'INVALID_GUIDE');
    return { ...guide, map };
  } catch (error) {
    // Keep child output, including private map diagnostics, off the bus.
    throw Error(error.code === 'ENOENT' ? 'WAYZ_NOT_INSTALLED' : 'WAYZ_GUIDE_UNAVAILABLE');
  }
}

export { project as projectGuide };
function project(map, guide) {
  check(isMap(map), 'INVALID_WAYZ_MAP');
  check(plain(guide), 'INVALID_GUIDE');
  const { action, turn, entry, axis, stop, count, fingerprint } = guide;
  const scoped = guide.map === undefined || guide.map === map;
  const approved = love.lb_guide(actions.indexOf(action), guide.continue === true, scoped);
  check(scoped, 'GUIDE_MAP_MISMATCH');
  if (!approved && guide.continue === false && quiet.includes(action)) return null;
  check(
    approved > 0 &&
      actions[approved] === action &&
      positive(turn) &&
      positive(entry) &&
      positive(count) &&
      axes.includes(axis) &&
      (stop === null || positive(stop)) &&
      valid(/^[a-f0-9]{64}$/, fingerprint),
    'INVALID_GUIDE'
  );
  // Do not forward free text. The receiver must re-check current constraints
  // with the map owner. A queued snapshot can be stale by the time it is seen.
  return { type: 'wayz.guide', v: 1, map, action, turn, entry, stop, axis, count, fingerprint };
}

export function deliveryKey(from, to, event) {
  // UUIDv8, stable per sender, target, map and structural guide state.
  const bytes = createHash('sha256')
    .update(JSON.stringify([event.type, event.v, from, to, event.map, event.fingerprint]))
    .digest();
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.subarray(0, 16).toString('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join('-');
}

function recipients(targets) {
  check(
    Array.isArray(targets) &&
      targets.length > 0 &&
      targets.length <= 64 &&
      targets.every((id) => valid(identity, id)),
    'WAYZ_NEEDS_EXACT_TARGETS'
  );
  return [...new Set(targets)];
}

// App-owned routing is intentionally separate from guide data. No default
// broadcast and no fallback to another route if a listener closes mid-flight.
export async function publishGuide(client, { map, targets, guide }) {
  const ids = recipients(targets);
  const event = project(map, guide);
  const deliveries = [];
  if (event) {
    for (const to of ids) {
      const rows = await client.find(to, { map, route: 'bus', limit: 100 });
      if (
        !rows.some(
          (row) =>
            row.id === to &&
            row.route === 'bus' &&
            Array.isArray(row.maps) &&
            row.maps.includes(map)
        )
      ) {
        deliveries.push({ to, status: 'not-subscribed' });
        continue;
      }
      const id = deliveryKey(client.id, to, event);
      deliveries.push(await client.send(to, JSON.stringify(event), id, 'bus', map));
    }
  }
  return { map, action: guide.action, event, deliveries };
}

// A file notification is a hint to re-query the owner's CLI, never the source
// of a message. Reconcile periodically even when directory watches are lost.
function changes(map, interval) {
  const root = join(process.env.AGENTWAYZ_HOME || join(homedir(), '.agentwayz'), 'following', map);
  let dirty = false,
    notify;
  function wake() {
    dirty = true;
    notify?.();
  }
  let watcher;
  try {
    watcher = watch(join(root, 'maps'), (_, file) => {
      if (!file || file === map + '.jsonl') wake();
    });
    watcher.on('error', () => watcher.close());
  } catch {
    /* timer fallback */
  }
  return {
    async wait() {
      if (!dirty)
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, interval);
          notify = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      notify = undefined;
      // Coalesce related journal writes and avoid overlapping CLI processes.
      await new Promise((resolve) => setTimeout(resolve, 120));
      dirty = false;
    },
    close: () => watcher?.close(),
  };
}

const help = `love-bridge wayz MAP --to EXACT_ID [--to OTHER_ID] [--id SENDER]
  --dry-run           Inspect a Guide without connecting or sending
  --watch             Stay in the foreground and follow changes (default once)
  --interval SECONDS  Periodic reconciliation while watching (1–300, default 10)
  Run in the owning session. Targets must subscribe with --map MAP.
  Only plan, work and verify produce events. No hook or user input is created.`;

export async function runWayz(args) {
  const { values: opts, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      to: { type: 'string', multiple: true },
      id: { type: 'string' },
      watch: { type: 'boolean' },
      once: { type: 'boolean' },
      interval: { type: 'string' },
      'dry-run': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (opts.help || !args.length) return console.log(help);
  const [map] = positionals;
  check(positionals.length === 1 && isMap(map), 'INVALID_WAYZ_MAP');
  const interval = Number(opts.interval ?? 10);
  check(
    !(opts.once && opts.watch) &&
      (!opts.interval || opts.watch) &&
      Number.isFinite(interval) &&
      interval >= 1 &&
      interval <= 300,
    'INVALID_WAYZ_OPTIONS'
  );
  const dry = opts['dry-run'];
  const targets = dry ? [] : recipients(opts.to);
  const id = opts.id ?? 'wayz:' + map;
  const out = (data) => console.log(JSON.stringify(data));
  let source,
    last,
    pending = targets;
  try {
    do {
      const guide = await readGuide(map);
      const event = project(map, guide);
      if (opts.watch && !source) source = changes(map, interval * 1000);
      const state = event?.fingerprint ?? guide.action;
      if (state !== last) pending = targets;
      if (!event || dry) {
        if (state !== last)
          out({ map, action: guide.action, event, dryRun: !!dry, deliveries: [] });
      } else if (pending.length) {
        const client = await connect({ id });
        try {
          const result = await publishGuide(client, { map, targets: pending, guide });
          const retry = result.deliveries
            .filter((row) => row.status === 'not-subscribed')
            .map((row) => row.to);
          if (state !== last || retry.length !== pending.length) out(result);
          const failed = result.deliveries.some(
            (row) => !['not-subscribed', 'queued', 'acked'].includes(row.status)
          );
          if (failed || (retry.length && !opts.watch)) {
            process.exitCode = 2;
            return;
          }
          pending = retry;
        } finally {
          client.close();
        }
      }
      last = state;
      if (!source || ['paused', 'stopped'].includes(guide.action)) return;
      await source.wait();
    } while (true);
  } finally {
    source?.close();
  }
}
