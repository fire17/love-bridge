import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

export const home = () =>
  resolve(process.env.LOVE_BRIDGE_HOME || process.env.LOVE_BUS_HOME || defaultHome());
function defaultHome() {
  const base = join(homedir(), '.local', 'state');
  const old = join(base, 'love-bus');
  return existsSync(join(old, 'mail.sqlite')) ? old : join(base, 'love-bridge');
}
export const socketPath = (dir) => join(dir, 'bus.sock');
export const messageId = randomUUID;
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const identity = /^[a-zA-Z0-9][a-zA-Z0-9:_.@-]{0,126}$/;
export function check(ok, code = 'INVALID_REQUEST') {
  if (!ok) throw Object.assign(new Error(code), { busError: code });
}
export function valid(pattern, value) {
  return typeof value === 'string' && pattern.test(value);
}
export function plain(x) {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}
function label(value = '', max = 180) {
  check(
    typeof value === 'string' &&
      value.length <= max &&
      !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(value)
  );
  return value.trim();
}
function labels(values = []) {
  check(Array.isArray(values) && values.length <= 16);
  return [...new Set(values.map((v) => label(v, 80)).filter(Boolean))];
}
function mapIds(values = []) {
  check(
    Array.isArray(values) && values.length <= 16 && values.every((v) => valid(identity, v)),
    'INVALID_MAP'
  );
  return [...new Set(values)];
}
export function profile(id, x) {
  check(plain(x));
  const { name, harness, project, topic, purpose, tags, plots } = x;
  return {
    id,
    name: label(name, 96) || id,
    harness: label(harness, 64) || 'app',
    project: label(project, 512),
    purpose: label(purpose),
    topic: label(topic),
    maps: mapIds(x.maps),
    plots: labels(plots),
    tags: labels(tags),
    updatedAt: Date.now(),
    route: 'bus',
  };
}
export function searchParams(x) {
  const { q, harness, project, plot, route, limit = 20, offset = 0 } = x;
  check(
    Number.isInteger(limit) &&
      limit > 0 &&
      limit <= 100 &&
      Number.isInteger(offset) &&
      offset >= 0 &&
      offset <= 1e6
  );
  check(x.live === undefined || typeof x.live === 'boolean');
  return {
    map: x.map === undefined ? undefined : mapIds([x.map])[0],
    live: x.live,
    q: label(q, 256),
    harness: label(harness),
    project: label(project, 512),
    plot: label(plot),
    route: label(route),
    limit,
    offset,
  };
}

// Measure limits in bytes even if a multi-byte character is split across writes.
export function lines(socket, max, consume) {
  let tail = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      if (tail.length + part.length > max) return socket.destroy();
      const frame = tail.length ? Buffer.concat([tail, part]) : part;
      if (end < 0) {
        tail = frame;
        return;
      }
      tail = Buffer.alloc(0);
      try {
        const msg = JSON.parse(frame.toString('utf8'));
        check(plain(msg));
        consume(msg);
      } catch {
        return socket.destroy();
      }
      start = end + 1;
    }
  });
}
