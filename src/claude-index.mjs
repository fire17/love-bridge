import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { uuid, valid } from './protocol.mjs';

// Historical Claude Code sessions have no general peer endpoint. Never open a
// transcript. The folder slug is a searchable project hint, not a reversible path.
export async function claudeFiles(home) {
  const root = join(home, 'projects');
  const records = new Map();
  const list = (dir) => readdir(dir, { withFileTypes: true }).catch(() => []);
  const dirs = (await list(root)).filter((d) => d.isDirectory());
  async function scan(d) {
    const path = join(root, d.name);
    for (const file of await list(path)) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const key = file.name.slice(0, -6);
      if (!valid(uuid, key)) continue;
      const info = await lstat(join(path, file.name)).catch(() => null);
      if (!info?.isFile() || info.uid !== process.getuid()) continue;
      const id = 'claude:' + key;
      if (records.get(id)?.updatedAt >= info.mtimeMs) continue;
      const project = d.name.replace(/[\p{Cc}\p{Cf}]/gu, '').slice(0, 512);
      records.set(id, {
        id,
        name: 'claude-' + key.slice(0, 8),
        harness: 'claude-code',
        project,
        status: 'indexed',
        route: 'discovery',
        updatedAt: Math.floor(info.mtimeMs),
      });
    }
  }
  for (let i = 0; i < dirs.length; i += 12) await Promise.all(dirs.slice(i, i + 12).map(scan));
  return [...records.values()];
}
