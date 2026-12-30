import { statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { check } from './protocol.mjs';

export function resources(dir) {
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  let stateBytes = 0;
  for (const name of ['owner.sqlite', 'mail.sqlite', 'mail.sqlite-wal', 'mail.sqlite-shm']) {
    stateBytes += statSync(join(dir, name), { throwIfNoEntry: false })?.size ?? 0;
  }
  return {
    uptimeSeconds: process.uptime(),
    cpuMicros: cpu.user + cpu.system,
    rssBytes: mem.rss,
    heapUsedBytes: mem.heapUsed,
    stateBytes,
  };
}

// Read-only compatibility for a still-running v0.2 service. Never restart it
// just to obtain a sample while a subscriber is waiting.
async function snapshot(client) {
  const state = await client.status();
  if (state.resources) return state;
  check(Number.isSafeInteger(state.pid) && state.pid > 0, 'INVALID_PID');
  const { execFileSync } = await import('node:child_process');
  const row = execFileSync('/bin/ps', ['-p', String(state.pid), '-o', 'rss=,time='], {
    encoding: 'utf8',
    timeout: 2000,
  }).trim();
  const parsed = /^(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(row);
  check(parsed, 'BRIDGE_UPGRADE_REQUIRED');
  const [, rss, d = 0, h = 0, m, sec] = parsed;
  state.resources = {
    sampleSeconds: performance.now() / 1000,
    cpuMicros: Math.round((d * 86400 + h * 3600 + m * 60 + Number(sec)) * 1e6),
    rssBytes: Number(rss) * 1024,
  };
  return state;
}

export async function vitals(client, { interval = 5, watch = false, json = false } = {}) {
  check(Number.isInteger(interval) && interval >= 1 && interval <= 600, 'INVALID_INTERVAL');
  let prev = (await snapshot(client)).resources;
  check(prev, 'BRIDGE_UPGRADE_REQUIRED');
  const mb = (n) => (n / 1048576).toFixed(1);
  do {
    await wait(interval * 1000);
    const { pid, mode, listening, records, queued, byRoute, resources: now } = await snapshot(client);
    const seconds =
      (now.uptimeSeconds ?? now.sampleSeconds) - (prev.uptimeSeconds ?? prev.sampleSeconds);
    const cpuOneCorePercent = Number(((now.cpuMicros - prev.cpuMicros) / seconds / 10000).toFixed(3));
    if (json) {
      console.log(
        JSON.stringify({
          pid,
          mode,
          listening,
          records,
          queued,
          byRoute,
          ...now,
          seconds,
          cpuOneCorePercent,
        })
      );
    } else {
      console.log(
        new Date().toLocaleTimeString() +
          ' · PID ' +
          pid +
          ' · ' +
          mode +
          ' · ' +
          seconds.toFixed(1) +
          ' s'
      );
      console.log(
        'CPU ' +
          cpuOneCorePercent +
          '% of one core · RSS ' +
          mb(now.rssBytes) +
          ' MiB' +
          (now.heapUsedBytes === undefined
            ? ' · v0.2 process sample'
            : ' · JS heap ' +
              mb(now.heapUsedBytes) +
              ' MiB · local database ' +
              mb(now.stateBytes) +
              ' MiB')
      );
      console.log(
        records +
          ' records · ' +
          listening +
          ' listening · ' +
          queued +
          ' queued · ' +
          Object.entries(byRoute)
            .map(([k, v]) => k + ' ' + v)
            .join(' · ')
      );
    }
    prev = now;
  } while (watch);
}
