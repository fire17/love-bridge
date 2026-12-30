import { accessSync, constants, mkdirSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const base = dirname(fileURLToPath(import.meta.url));
const cli = join(base, 'bin', 'love-bridge.mjs');
const skill = join(base, 'skill', 'love-bridge');
const bin = join(homedir(), '.local', 'bin');

function linkState(source, target) {
  try {
    return readlinkSync(target) === source ? 'ours' : 'other';
  } catch (error) {
    if (error.code === 'ENOENT') return 'missing';
    if (error.code === 'EINVAL') return 'other';
    throw error;
  }
}

function setup() {
  const { values } = parseArgs({
    options: {
      legacy: { type: 'boolean' },
      remove: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    console.log('node setup.mjs [--legacy]   Link love-bridge and both skills. Add love-bus CLI with --legacy.');
    console.log('node setup.mjs --remove     Unlink only shortcuts pointing to this checkout.');
    return;
  }

  const links = [[cli, join(bin, 'love-bridge')]];
  const configDirs = [
    process.env.CODEX_HOME || join(homedir(), '.codex'),
    process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
  ];
  for (const config of new Set(configDirs.map((dir) => resolve(dir)))) {
    links.push([skill, join(config, 'skills', 'love-bridge')]);
  }
  // Leave old checkouts in place. An opt-in alias serves callers using the old command.
  if (values.legacy || values.remove) links.push([cli, join(bin, 'love-bus')]);

  if (values.remove) {
    for (const [source, target] of links) {
      if (linkState(source, target) !== 'ours') continue;
      unlinkSync(target);
      console.log('Unlinked', target);
    }
    return;
  }

  accessSync(cli, constants.X_OK);
  accessSync(join(skill, 'SKILL.md'), constants.R_OK);
  // Check all destinations first. symlinkSync also refuses an unexpected concurrent creation.
  const conflicts = links.filter(([src, dest]) => linkState(src, dest) === 'other');
  if (conflicts.length) {
    for (const [, dest] of conflicts) console.error('Existing path preserved', dest);
    process.exitCode = 1;
    return;
  }
  for (const [source, target] of links) {
    if (linkState(source, target) === 'ours') continue;
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(source, target);
    console.log('Linked', target);
  }
}

try {
  setup();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
