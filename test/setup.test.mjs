import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-setup-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'fake home');
  const base = join(root, 'checkout');
  const bin = join(home, '.local', 'bin');
  const cli = join(base, 'bin', 'love-bridge.mjs');
  const skill = join(base, 'skill', 'love-bridge');
  const setup = join(base, 'setup.mjs');
  const env = { HOME: home, PATH: process.env.PATH };
  for (const dir of [home, dirname(cli), skill]) mkdirSync(dir, { recursive: true });
  copyFileSync(new URL('../setup.mjs', import.meta.url), setup);
  copyFileSync(new URL('../skill/love-bridge/SKILL.md', import.meta.url), join(skill, 'SKILL.md'));
  writeFileSync(cli, '#!/usr/bin/env node\nconsole.log("bridge");\n', { mode: 0o755 });
  const run = (...args) =>
    spawnSync(process.execPath, [setup, ...args], { env, cwd: home, encoding: 'utf8' });
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
  };
  return { run, ok, env, home, cli, skill, bin, base };
}

test('a fresh install links only Love Bridge and is repeatable and reversible', (t) => {
  const { ok, env, home, cli, skill, bin } = fixture(t);
  const command = join(bin, 'love-bridge');
  const links = ['.codex', '.claude'].map((dir) => join(home, dir, 'skills', 'love-bridge'));
  ok();
  ok();
  assert.equal(readlinkSync(command), cli);
  assert.equal(spawnSync(command, [], { env, encoding: 'utf8' }).stdout, 'bridge\n');
  assert.equal(existsSync(join(bin, 'love-bus')), false);
  for (const path of links) {
    assert.equal(readlinkSync(path), skill);
    assert.match(readFileSync(join(path, 'SKILL.md'), 'utf8'), /^name: love-bridge$/m);
  }
  ok('--remove');
  ok('--remove');
  for (const path of [command, ...links]) assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined);
});

test('custom config roots can coincide and the optional legacy CLI serves the same checkout', (t) => {
  const { ok, env, home, cli, skill, bin } = fixture(t);
  env.CODEX_HOME = env.CLAUDE_CONFIG_DIR = join(home, 'shared config');
  ok('--legacy');
  ok('--legacy');
  const alias = join(bin, 'love-bus');
  assert.equal(readlinkSync(alias), cli);
  assert.equal(readlinkSync(join(env.CODEX_HOME, 'skills/love-bridge')), skill);
  assert.equal(existsSync(join(home, '.codex')), false);
  assert.equal(existsSync(join(home, '.claude')), false);
  assert.equal(existsSync(join(env.CODEX_HOME, 'skills/love-bus')), false);
  ok('--remove');
  assert.equal(existsSync(alias), false);
});

test('old installation and orphan links survive setup and removal', (t) => {
  const { run, ok, home, bin } = fixture(t);
  const old = join(home, 'older checkout');
  const paths = [
    [join(bin, 'love-bus'), join(old, 'bin/love-bus.mjs')],
    [join(home, '.codex/skills/love-bus'), join(old, 'skill/love-bus')],
    [join(home, '.claude/skills/love-bus'), join(old, 'skill/love-bus')],
  ];
  for (const [path, source] of paths) {
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(source, path);
  }
  ok();
  assert.equal(run('--legacy').status, 1);
  ok('--remove');
  for (const [path, source] of paths) assert.equal(readlinkSync(path), source);
});

test('refuse occupied paths before creating other links and preserve replacements on removal', (t) => {
  const { run, ok, home, bin } = fixture(t);
  const conflict = join(home, '.claude/skills/love-bridge');
  const command = join(bin, 'love-bridge');
  mkdirSync(conflict, { recursive: true });
  assert.equal(run().status, 1);
  assert.equal(existsSync(command), false);
  assert.ok(lstatSync(conflict).isDirectory());
  rmSync(conflict, { recursive: true });
  ok();
  unlinkSync(conflict);
  symlinkSync('unrelated', conflict);
  unlinkSync(command);
  writeFileSync(command, 'keep');
  assert.equal(run().status, 1);
  ok('--remove');
  assert.equal(readFileSync(command, 'utf8'), 'keep');
  assert.equal(readlinkSync(conflict), 'unrelated');
  assert.equal(existsSync(join(home, '.codex/skills/love-bridge')), false);
});

test('incomplete packages and invalid options cannot create broken shortcuts', (t) => {
  const { run, cli, bin } = fixture(t);
  assert.equal(run('--remvoe').status, 1);
  unlinkSync(cli);
  assert.equal(run().status, 1);
  assert.equal(existsSync(bin), false);
});
